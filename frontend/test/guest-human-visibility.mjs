#!/usr/bin/env node
/**
 * 0015 · 跨身份可见性补测:访客 × human「分享我自己」(0074 的缺口,2026-12-19 复盘 0014 第二块立单)。
 *
 * 为什么存在:0074(ee10ed33)让 human 进访客 allow-list(`entityIsShareable`)并给 `visibleMessagesOf`
 * 加了 human 投影分支(人的回复 → role:"assistant" 无条件可见),但全库访客侧浏览器断言为零
 * (grep -ci human:guest-shell/guest-owner/guest-join-banner/guest-room-dm 全 0)——
 * 正是 e2e-runbook §3.0 说的「每一层断言都绿,用户打开界面却找不到入口」形状。
 *
 * 一条链七个断言(用户口径:1 场景 1 条、只断最终效果;全部「用户看得见/点得到」或直接读真状态,不查接口细节):
 * - A1 入口可达:访客登录后,左栏助手列出现「我」(human 显示名)这一行,可点;
 * - A2 能发言:选中它 → 在其项目分组新建会话 → 发一条消息 → 自己的消息上屏(role=user);
 * - A3 人的回复可见:主人侧往 human 会话追加一条(透传,不跑模型)→ 访客重载后看到它,
 *   且在 assistant 侧(不是自己那条);
 * - A5 恢复渲染:reload 后 guest-conversation 打开(直接断言,不以"没 crash"表绿);
 * - A6 恢复正确:恢复的就是刚才那条(访客自己的消息仍在屏);
 * - A7 键隔离:reload 后 owner 键空间零写入(localStorage 无 lifeos.lastSession.*;0080 键身份隔离);
 * - A4 反向不可见:授权不含 human 的另一个访客,助手列没有这一行(同文件内双向收口)。
 *
 * A5/A6/A7 与 coder tripwire(evidence/guest-key-isolation.mjs)③④⑤同源,并入 oracle 后
 * 恢复语义的红以**断言失败**形式出现,不再是 TimeoutError crash(架构 2026-12-19 指出:
 * crash 只证明"没炸就能过",不证明恢复语义对)。
 *
 * 夹具(全真链路,无 route-mock——本链测的就是真投影 × 真渲染):
 * - 隔离实例由 run-isolated 管(mkdtemp 家目录 + 种子 + 后端 + vite,跑完即删);
 *   目标脚本经 `APP_URL`(vite,/api 已代理到后端)与 `LIFEOS_HOME`(隔离家目录)接入;
 * - human 实体写隔离家目录(与 test/human-share.test.mjs 同形态:实体文件=agent.json,createAgent 只建 ai);
 * - 开关/邀请码/注册/发言全部走真 API(经 vite 代理,loopback=主人身份);
 *   访客 cookie 由真注册响应注入浏览器(任务书授权「前置可以脚本造」;登录后的壳与链路才是断言对象,
 *   portal 表单提交是前端实现细节——实测 2026-12-19 click 未触发 onSubmit,不把断言押在它上)。
 *
 * 运行:`node frontend/test/run-isolated.mjs --seed frontend/test/guest-human-visibility.mjs`
 * (不要直接 `node` 本脚本:它依赖 run-isolated 的 APP_URL/LIFEOS_HOME;也不得自起第二实例——
 *  两个 vite 同时冷启动会抢依赖预构建锁,实测 2026-12-19 60s 超时)。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const { chromium } = pw;
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const AI = { agentId: "lifeosagent", projectId: "workspace" };
const HUMAN = { id: "me", name: "我" };            // 显示名「我」:任务书 A1 原词;访客用户名叫「小明」避免撞名
const AI_NAME = "Life Agent";

/** 经 vite 代理打后端(源 IP = 本机 → loopback 判定 = 主人身份;访客请求显式带 cookie)。 */
const api = async (appUrl, path, init = {}) => {
  const response = await fetch(`${appUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await response.text();
  let body;
  try { body = text === "" ? undefined : JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};

const appUrl = process.env.APP_URL ?? "";
const home = process.env.LIFEOS_HOME ?? "";
if (appUrl === "" || home === "") {
  console.error("缺 APP_URL / LIFEOS_HOME:请用 `node frontend/test/run-isolated.mjs --seed frontend/test/guest-human-visibility.mjs` 跑(实例由它管,不自起)。\n依据见 isolated-instance.mjs 头注:两个 vite 同起会抢依赖预构建锁。");
  process.exit(2);
}
const pageErrors = [];
const consoleBad = [];

try {
  // ── 夹具 ────────────────────────────────────────────────────────────────
  // human 实体(实体文件 = agent.json,与 ai 同形;createAgent 只建 ai,见 human-share UT 同款做法)。
  const agentDir = join(home, "agents", HUMAN.id);
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "agent.json"), JSON.stringify({
    schemaVersion: 1, id: HUMAN.id, name: HUMAN.name, description: "分享我自己", kind: "human",
    defaultProjectId: AI.projectId,
  }, null, 2));

  const opened = await api(appUrl, `/api/agents/${HUMAN.id}/external`, {
    method: "PUT", body: JSON.stringify({ enabled: true }),
  });
  if (opened.status !== 200) throw new Error(`夹具失败:开 human external → ${opened.status} ${JSON.stringify(opened.body)}`);
  // ai 同开(种子出厂 ai 的对外开关是关的;邀请码 allowed 里每条 scope 都要 entityIsShareable,validateScopes)。
  const openedAi = await api(appUrl, `/api/agents/${AI.agentId}/external`, {
    method: "PUT", body: JSON.stringify({ enabled: true }),
  });
  if (openedAi.status !== 200) throw new Error(`夹具失败:开 ai external → ${openedAi.status} ${JSON.stringify(openedAi.body)}`);

  // 邀请码甲:allowed 含 ai + human(访客甲用);邀请码乙:只 ai(访客乙用,A4)。
  // requireApproval:false 显式传——pending 用户会被 portal 拦在审批屏进不了壳。
  const inviteA = await api(appUrl, "/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [AI, { agentId: HUMAN.id, projectId: AI.projectId }], requireApproval: false }),
  });
  const inviteB = await api(appUrl, "/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [AI], requireApproval: false }),
  });
  if (inviteA.status !== 201 || inviteB.status !== 201) {
    throw new Error(`夹具失败:建邀请码 → A=${inviteA.status} ${JSON.stringify(inviteA.body)} / B=${inviteB.status} ${JSON.stringify(inviteB.body)}`);
  }

  const browser = await chromium.launch();
  /** 真注册拿 cookie 注入浏览器,打开访客壳。返回 {context, page}。 */
  const registerGuest = async (code, username) => {
    const reg = await api(appUrl, "/api/guest/register", {
      method: "POST", body: JSON.stringify({ code, username, email: `${username}@example.com` }),
    });
    if (reg.status !== 200) throw new Error(`夹具失败:注册 ${username} → ${reg.status} ${JSON.stringify(reg.body)}`);
    if (reg.body.user?.status !== "active") throw new Error(`夹具失败:${username} 状态 ${reg.body.user?.status}(非 active 进不了壳)`);
    const setCookie = reg.headers.get("set-cookie") ?? "";
    const [nameValue] = setCookie.split(";");
    const eq = nameValue.indexOf("=");
    const context = await browser.newContext();
    await context.addCookies([{ name: nameValue.slice(0, eq), value: nameValue.slice(eq + 1), url: appUrl }]);
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(String(error)));
    page.on("console", (message) => {
      if (message.type() === "error" && !/403|WebSocket|ws/.test(message.text())) consoleBad.push(message.text());
    });
    await page.goto(`${appUrl}/g/${code}`, { waitUntil: "domcontentloaded" });
    // 已登录访客打开链接 → 直接进壳(左栏助手列出现);等不到时把页面状态打出来(排障:停在哪个屏)。
    try {
      await page.waitForSelector('[aria-label="助手列"]', { timeout: 15000 });
    } catch {
      const state = await page.evaluate(() => ({
        testids: [...document.querySelectorAll("[data-testid]")].map((el) => el.getAttribute("data-testid")).slice(0, 30),
        error: document.querySelector('[data-testid="guest-error"], [data-testid="guest-pending"], [data-testid="guest-invalid"]')?.textContent ?? "(无错误屏)",
      }));
      throw new Error(`访客 ${username} 未进壳:当前页面 ${JSON.stringify(state)}`);
    }
    return { context, page };
  };

  // ── 访客甲:整条正向链 ──────────────────────────────────────────────────
  const { context: ctxA, page: pageA } = await registerGuest(inviteA.body.code, "小明");

  // A1 入口可达:左栏助手列出现「我」这一行且可点。定位从助手列容器出发(归属层级,不用全局文本搜索)。
  const leftText = await pageA.evaluate(() => document.querySelector('[aria-label="助手列"]')?.innerText ?? "(无助手列)");
  console.log(`[诊断] 助手列全文:${JSON.stringify(leftText)}`);
  const humanRow = pageA.locator('[aria-label="助手列"] [role="button"]', { hasText: HUMAN.name });
  const a1count = await humanRow.count();
  const a1visible = a1count === 1 ? await humanRow.first().isVisible() : false;
  check("A1 访客左栏助手列出现「我」(human)且可点", a1count === 1 && a1visible,
    `助手列内命中 ${a1count} 行,visible=${a1visible}`);
  if (a1count > 0) await humanRow.first().click();

  // A2 能发言:选中 human → 在其 workspace 分组新建会话 → 发消息 → 自己的消息上屏(role=user)。
  // A1 红时(无 human 行可点)当前选中对象仍是启动默认的第一个 ai——此时继续操作验证的是给 ai 发言,
  // 与断言语义(给「我」发言)不符:直接标红不继续,不给假绿。
  if (a1count === 0) {
    check("A2 访客给「我」发消息,消息上屏(user 侧)", false, "前置失败:A1 无 human 行可点,当前选中的是默认 ai");
    check("A3 人的回复访客可见,且在 assistant 侧(人的话 ≠ 访客的话)", false, "前置失败:同 A2");
    check("A5 reload 后会话恢复渲染(guest-conversation 打开)", false, "前置失败:同 A2");
    check("A6 恢复的是刚才那条(访客自己的消息仍在屏)", false, "前置失败:同 A2");
    check("A7 reload 后 owner 键空间零写入(lifeos.lastSession.*)", false, "前置失败:同 A2");
  } else {
  await pageA.locator('[data-testid="group-header"][data-group-name="workspace"]')
    .getByRole("button", { name: "在 workspace 新建会话" }).click();
  await pageA.waitForSelector('[data-testid="guest-conversation"]', { timeout: 15000 });
  const sentText = "你好,在吗";
  await pageA.locator('[data-testid="guest-conversation"] textarea[aria-label="输入消息"]').fill(sentText);
  await pageA.locator('[data-testid="guest-conversation"] button[aria-label="发送"]').click();
  await pageA.waitForSelector('[data-testid="guest-message"][data-role="user"]', { timeout: 15000 });
  const userRows = await pageA.locator('[data-testid="guest-message"][data-role="user"]').allInnerTexts();
  check("A2 访客给「我」发消息,消息上屏(user 侧)", userRows.some((text) => text.includes(sentText)),
    `user 侧 ${userRows.length} 条:${JSON.stringify(userRows.slice(0, 2))}`);

  // A3 人的回复可见:主人侧往 human 会话追加一条(loopback 身份;透传分支,appendHumanMessage)。
  // 会话 id 从访客视角拿(访客 cookie → GET /api/guest/sessions),不猜内部 id 形状。
  const cookies = await ctxA.cookies(appUrl);
  const guestCookie = cookies.find((cookie) => cookie.name.startsWith("lifeos")) ?? cookies[0];
  const sessionsOfA = await api(appUrl, "/api/guest/sessions", { headers: { cookie: `${guestCookie.name}=${guestCookie.value}` } });
  const rows = (sessionsOfA.body?.items ?? sessionsOfA.body ?? []);
  const humanSession = (Array.isArray(rows) ? rows : []).find((row) => row.agentId === HUMAN.id) ?? rows[0];
  const sessionId = humanSession?.sessionId ?? humanSession?.id;
  if (sessionId === undefined) throw new Error(`夹具失败:拿不到访客×human 的会话 id(${JSON.stringify(sessionsOfA.body).slice(0, 200)})`);
  const replyText = "在的,有事说";
  const appended = await api(appUrl, `/api/agents/${HUMAN.id}/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: replyText }),
  });
  if (appended.status !== 201) throw new Error(`夹具失败:主人侧 human 会话发言 → ${appended.status} ${JSON.stringify(appended.body)}`);
  // 访客重载(重走真投影真渲染),人的消息在 assistant 侧、且不是访客自己那条。
  // 注意:这里不把「conversation 出现」做成 waitForSelector——0079/0080 后恢复链被注释时
  // 它会 crash(TimeoutError),那只能证明"没炸"不能证明恢复语义对(架构 2026-12-19 指出)。
  // 改成有限等待 + 直接断言:A5 断言渲染本身,A3 断言恢复语义,A6 断言恢复的就是刚才那条。
  await pageA.reload({ waitUntil: "domcontentloaded" });
  const conversationShown = await pageA.waitForSelector('[data-testid="guest-conversation"]', { timeout: 8000 }).then(() => true).catch(() => false);
  const assistantRows = await pageA.locator('[data-testid="guest-message"][data-role="assistant"]').allInnerTexts();
  const userRowsAfter = await pageA.locator('[data-testid="guest-message"][data-role="user"]').allInnerTexts();
  const a3 = conversationShown
    && assistantRows.some((text) => text.includes(replyText))
    && !userRowsAfter.some((text) => text.includes(replyText))
    && userRowsAfter.some((text) => text.includes(sentText));
  check("A3 人的回复访客可见,且在 assistant 侧(人的话 ≠ 访客的话)", a3,
    `恢复打开=${conversationShown} assistant=${JSON.stringify(assistantRows.slice(0, 2))} user=${JSON.stringify(userRowsAfter.slice(0, 2))}`);

  // A5 恢复链本身(reload 后会话恢复打开):直接断言渲染,不以"没 crash"表绿。
  check("A5 reload 后会话恢复渲染(guest-conversation 打开)", conversationShown,
    conversationShown ? "恢复链走到" : "reload 后 guest-conversation 未渲染——恢复链未走(见 0080 恢复点)");
  // A6 恢复的是刚才那条会话:自己的消息还在屏上(若恢复到别的会话/草稿,它不会在)。
  check("A6 恢复的是刚才那条(访客自己的消息仍在屏)", userRowsAfter.some((text) => text.includes(sentText)),
    `user 侧 ${userRowsAfter.length} 条:${JSON.stringify(userRowsAfter.slice(0, 2))}`);
  // A7 owner 键空间零污染:访客活动 + reload 后,localStorage 不得出现 lifeos.lastSession.*(0080 键隔离)。
  const ownerKeys = await pageA.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("lifeos.lastSession.")));
  check("A7 reload 后 owner 键空间零写入(lifeos.lastSession.*)", ownerKeys.length === 0,
    ownerKeys.length === 0 ? "无 owner 会话键" : `发现 owner 键:${JSON.stringify(ownerKeys)}`);
  }

  // A4 反向不可见:授权不含 human 的访客乙,助手列没有「我」这一行(同一文件内收口双向)。
  const { context: ctxB, page: pageB } = await registerGuest(inviteB.body.code, "老张");
  const humanRowB = pageB.locator('[aria-label="助手列"] [role="button"]', { hasText: HUMAN.name });
  const aiRowB = pageB.locator('[aria-label="助手列"] [role="button"]', { hasText: AI_NAME });
  const bHuman = await humanRowB.count();
  const bAi = await aiRowB.count();
  check("A4 无 human 授权的访客看不到「我」(同页助手列,ai 行仍在做对照)", bHuman === 0 && bAi >= 1,
    `human 行=${bHuman},ai 行=${bAi}`);

  // 全程:无 pageerror、无意外 console error(guest-shell 同款惯例)。
  check("全程 console/pageerror 干净", pageErrors.length === 0 && consoleBad.length === 0,
    `pageerror=${pageErrors.slice(0, 2)} console=${consoleBad.slice(0, 2)}`);

  await ctxA.close();
  await ctxB.close();
  await browser.close();
} catch (error) {
  // 实例(backend/vite/家目录)由 run-isolated 统一生灭,这里只关浏览器(浏览器句柄随进程退出亦可)。
  // 顶层 catch:夹具失败或断言异常时把原因打出来再红(run-isolated 会透传退出码并清实例)。
  console.error(error);
  process.exit(1);
}

const failed = results.filter((row) => !row.ok);
console.log(`\n${results.length - failed.length}/${results.length} pass`);
process.exit(failed.length === 0 ? 0 : 1);
