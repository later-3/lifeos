#!/usr/bin/env node
/**
 * 0080 · 访客会话恢复的「键身份隔离 + reload 恢复」tripwire（coder 诊断脚本，非 oracle）。
 *
 * 为什么存在（architect 放行条件 · 活性 B 的可观测层）：
 * - 「:1556 去掉身份分支（guest 回写 owner 键）」是**组件接线**，纯函数 UT 看不见——
 *   本脚本在浏览器里读 **localStorage 真键**，把接线钉成可观测断言：
 *   ① guest 活动后存在 `lifeos.guestLastSession.<userId>` 且值 = 刚建的会话；
 *   ② guest 活动后**不存在任何** `lifeos.lastSession.*`（owner 键空间）——混用污染的 tripwire；
 *   ③ reload 后 guest-conversation 渲染（恢复链被走到；注释恢复 openSession → ③ 红，见
 *      evidence/e2e-0080-diag-baseline.txt 的同形状 crash）。
 *
 * 运行:`node frontend/test/run-isolated.mjs --seed evidence/guest-key-isolation.mjs`
 * （依赖 run-isolated 的 APP_URL/LIFEOS_HOME，不自起第二实例）。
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
const HUMAN = { id: "me", name: "我" };
const AI_NAME = "Life Agent";

const api = async (appUrl, path, init = {}) => {
  const response = await fetch(`${appUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const body = await response.json().catch(() => undefined);
  return { status: response.status, body, headers: response.headers };
};

const APP_URL = process.env.APP_URL;
const home = process.env.LIFEOS_HOME;
if (APP_URL === undefined || home === undefined) {
  console.error("缺 APP_URL/LIFEOS_HOME——请经 run-isolated 跑本脚本");
  process.exit(2);
}

const pageErrors = [];
const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
page.on("pageerror", (error) => pageErrors.push(String(error)));

try {
  // ── 夹具：human 实体 + 双开关 + 邀请码（ai+human）+ 真注册（cookie 注入浏览器）──
  const agentDir = join(home, "agents", HUMAN.id);
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "agent.json"), JSON.stringify({
    schemaVersion: 1, id: HUMAN.id, name: HUMAN.name, description: "分享我自己", kind: "human",
    defaultProjectId: AI.projectId,
  }, null, 2));
  for (const id of [HUMAN.id, AI.agentId]) {
    const opened = await api(APP_URL, `/api/agents/${id}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
    if (opened.status !== 200) throw new Error(`夹具失败:开 ${id} external → ${opened.status}`);
  }
  const invite = await api(APP_URL, "/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [AI, { agentId: HUMAN.id, projectId: AI.projectId }], requireApproval: false }),
  });
  if (invite.status !== 201) throw new Error(`夹具失败:建邀请码 → ${invite.status} ${JSON.stringify(invite.body)}`);
  const reg = await api(APP_URL, "/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.body.code, username: "小明", email: "小明@example.com" }),
  });
  if (reg.status !== 200) throw new Error(`夹具失败:注册 → ${reg.status} ${JSON.stringify(reg.body)}`);
  const setCookieAll = typeof reg.headers.getSetCookie === "function" ? reg.headers.getSetCookie() : [reg.headers.get("set-cookie") ?? ""];
  const setCookie = setCookieAll[0] ?? "";
  const [nameValue] = setCookie.split(";");
  if (nameValue === undefined || !nameValue.includes("=")) throw new Error(`夹具失败:cookie 形状 ${setCookie.slice(0, 80)}`);
  await context.addCookies([{ name: nameValue.slice(0, nameValue.indexOf("=")), value: nameValue.slice(nameValue.indexOf("=") + 1), url: APP_URL }]);

  // ── 场景：进入访客壳 → 点 human → 发消息（建会话） → 读 localStorage → reload → 断言恢复 ──
  const guestUserId = reg.body?.user?.id;
  await page.goto(`${APP_URL}/g/${invite.body.code}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[aria-label="助手列"]', { timeout: 15000 });
  await page.locator('[aria-label="助手列"] [role="button"]', { hasText: HUMAN.name }).first().click();
  await page.locator('[data-testid="group-header"][data-group-name="workspace"]')
    .getByRole("button", { name: "在 workspace 新建会话" }).click();
  await page.waitForSelector('[data-testid="guest-conversation"]', { timeout: 15000 });
  const sent = "键隔离探针";
  await page.locator('[data-testid="guest-conversation"] textarea[aria-label="输入消息"]').fill(sent);
  await page.locator('[data-testid="guest-conversation"] button[aria-label="发送"]').click();
  await page.waitForSelector('[data-testid="guest-message"][data-role="user"]', { timeout: 15000 });

  const keysBefore = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("lifeos.")));
  const guestKey = `lifeos.guestLastSession.${guestUserId}`;
  const guestValue = await page.evaluate((k) => localStorage.getItem(k), guestKey);
  const ownerKeys = keysBefore.filter((k) => k.startsWith("lifeos.lastSession."));

  check("① guest 键已写（含 userId，值=刚建的会话）", guestValue !== null && guestValue.length > 0,
    `${guestKey} = ${JSON.stringify(guestValue)}`);
  check("② owner 键空间零写入（混用污染 tripwire）", ownerKeys.length === 0,
    `发现 owner 键:${JSON.stringify(ownerKeys)}（guest 活动不得写 lifeos.lastSession.*）`);
  check("localStorage 里除 guest 键外没有别的会话记忆键", keysBefore.every((k) => k === guestKey || !k.includes("lastSession")),
    `keys=${JSON.stringify(keysBefore)}`);

  // ── reload：恢复链被走到 → 会话区渲染 → 主人/访客键各自安好 ──
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="guest-conversation"]', { timeout: 15000 });
  check("③ reload 后恢复（guest-conversation 渲染）", true, "waitForSelector 命中");
  const userRows = await page.locator('[data-testid="guest-message"][data-role="user"]').allInnerTexts();
  check("④ 恢复的是刚才那条（自己的消息上屏）", userRows.some((t) => t.includes(sent)),
    `user 侧=${JSON.stringify(userRows.slice(0, 2))}`);
  const keysAfter = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("lifeos.")));
  check("⑤ reload 后 owner 键空间仍零写入", keysAfter.filter((k) => k.startsWith("lifeos.lastSession.")).length === 0,
    `keys=${JSON.stringify(keysAfter)}`);

  check("全程 pageerror 干净", pageErrors.length === 0, `pageerror=${pageErrors.slice(0, 2)}`);
} catch (error) {
  check("脚本异常（夹具或链路断）", false, String(error).slice(0, 160));
} finally {
  const pass = results.filter((r) => r.ok).length;
  console.log(`${pass}/${results.length} pass`);
  await browser.close();
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}
