#!/usr/bin/env node
/**
 * 冷启动属主契约（Task 0045 · UI 契约）：**跨 Agent 子会话是最近活跃 → 冷启动 → 不许 404**。
 *
 * 场景（0045 任务书 §3.3 / architect 诊断 drive 第 7 条）：
 *   以 architect 打开列表、URL 不带 ?session=、列表里最近活跃的一条是**跨 Agent 子会话**（属主 coder）
 *   → 旧行为：`openSession(侧栏Agent, 子会话)` → 404 四连 + console.error；
 *   修复（α）：openSession 前按 `rowAgentIdOf(row)` 取**行属主**；属主不可见 → 安静回草稿。
 *
 * 断言：
 *   COLD-1 整页无任何 HTTP >= 400（用错属主必然 404 四连——这是「用对属主」的间接但强判据）；
 *   COLD-2 无 pageerror / console.error；
 *   COLD-3 自动打开的就是属主 + 该会话（子会话标题出现在右栏会话头）。
 *
 * 夹具：与 0082 的 drive-0082-sra.mjs / session-row-avatar.mjs 夹具**同源**（内联在此，
 * 免跨 worktree 依赖；0082 是未合分支，不能 import 它的文件）。
 * 运行：node frontend/test/run-isolated.mjs frontend/test/cold-start-owner.mjs
 * （launchIsolated 自管实例；chromium **不传 executablePath**——0068 沙箱下显式传会 bind 失败，
 *   见 architect 诊断 §2，本脚本默认形态即沙箱可用。）
 * 退出码：0 = 全绿；1 = 断言红。
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { launchIsolated } from "./isolated-instance.mjs";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail !== "" ? ` —— ${detail}` : ""}`);
}
const pw = await import("/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js");
const { chromium } = pw.default ?? pw;

// ─── 夹具（幂等，固定 id 可重跑；与 0082 夹具同源）───────────────────────────

const OWNER = "architect";   // 侧栏 Agent（打开列表的人）
const EXECUTOR = "coder";    // 子会话属主（跨 Agent）
const PROJECT = "workspace";
const PARENT_ID = "s-parent-0045";
const CHILD_ID = "s-child-0045";
const USER_SESSION_ID = "s-user-0045";
/**
 * 夹具时间用**相对现在**（2026-12-21 修）：写死日期会在跨零点后落进「昨天」桶，
 * 而日期桶默认折叠（`collapsedDateBuckets ?? (bucket === "today")`）→ COLD-0 假红、会话又不影响直接开。
 * 相对时间保证任何时候都在「今天」桶（同时保持「子会话是最近活跃」这个复现前提）。
 */
const TS = new Date(Date.now() - 60 * 60 * 1000).toISOString();
/** 隔离实例的家目录（main 里赋值；夹具函数在模块级引用它）。 */
let HOME = "";

const writeJson = (path, data) => {
  // 原子写（tmp + rename）：夹具进程与后端扫描并发时，后端不会读到半写的 JSON（偶发 500 /api/entities 的根因）。
  const tmp = `${path}.tmp-${process.pid}`;
  mkdirSync(dirname(tmp), { recursive: true });
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, path);
};
const sessionLine = (object) => `${JSON.stringify(object)}\n`;

function writeAgentDef(id, extra = {}) {
  writeJson(join(HOME, "agents", id, ["agent", "json"].join(".")), { schemaVersion: 1, id, name: extra.name ?? id, ...extra });
}

function writeSession(agentId, sessionId, name, entries) {
  const lines = [
    { type: "session", version: 3, id: sessionId, timestamp: TS, cwd: "/tmp" },
    { type: "session_info", id: "si", timestamp: TS, name },
    ...entries,
  ];
  const dir = join(HOME, "agents", agentId, "projects", PROJECT, "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `2026-12-20T00-00-00-000Z_${sessionId}.jsonl`), lines.map(sessionLine).join(""), "utf8");
}

const userMessage = (text) => ({ type: "message", timestamp: TS, message: { role: "user", content: [{ type: "text", text }] } });
const originAgent = (agentId, initiatorSessionId) => ({
  type: "custom", timestamp: TS, customType: "lifeos_turn_origin",
  data: { kind: "agent", agentId, via: "lifeos_send", initiatorSessionId, callId: "tc-0045" },
});
const originUser = () => ({ type: "custom", timestamp: TS, customType: "lifeos_turn_origin", data: { kind: "user" } });
const childLink = () => ({
  type: "custom", timestamp: TS, customType: "lifeos_child_link",
  data: { sessionId: CHILD_ID, agentId: EXECUTOR, projectId: PROJECT, origin: "tool", toolCallId: "tc-0045" },
});

function seedFixture() {
  writeAgentDef(OWNER, { name: "Architect" });
  writeAgentDef(EXECUTOR, { name: "Coder" });
  const projectManifest = join(HOME, "projects", PROJECT, ["project", "json"].join("."));
  if (!existsSync(projectManifest)) {
    writeJson(projectManifest, { schemaVersion: 1, id: PROJECT, name: PROJECT });
  }
  // 父会话（architect 名下）：登记指向 coder 子会话的边（边 = 授权）
  writeSession(OWNER, PARENT_ID, "父会话（派活方）", [userMessage("派个活"), childLink()]);
  // 跨 Agent 子会话（coder 名下）：**它要成为列表里最近活跃的一条**（复现条件）
  writeSession(EXECUTOR, CHILD_ID, "子会话（执行方）", [originAgent(OWNER, PARENT_ID), userMessage("收到，开始干活")]);
  // architect 自己的会话（更早，仍在今天桶）
  writeSession(OWNER, USER_SESSION_ID, "和 Architect 的日常对话", [originUser(), userMessage("你好")]);
}

// ─── main ────────────────────────────────────────────────────────────────

async function main() {
  const t0 = Date.now();
  /*
   * 夹具必须在**后端启动前**写入：会话索引在后端启动时扫描（2026-12-21 合入的新基层）；
   * 启动后再写文件不会进 /groups 列表 —— COLD-0 会红而会话又能直接打开。
   * launchIsolated 提供 prepare 钩子（seed:true 的固定种子之后、后端 spawn 之前）。
   */
  const instance = await launchIsolated({ seed: true, backend: true, prepare: (home) => { HOME = home; seedFixture(); } });
  console.log(`[cold-start] 隔离实例就绪 ${instance.appUrl}（后端 ${instance.backendUrl ?? "无"}，起实例 ${(Date.now() - t0) / 1000 | 0}s）`);
  try {
    HOME = instance.home;

    const browser = await chromium.launch({ headless: true, timeout: 30000 });
    // 先问后端要一次列表（夹具有效性直判；前端 rows=[] 时用它区分“数据没进去” vs “界面没画”）。
    const probe = await fetch(`${instance.backendUrl}/api/agents/${OWNER}/groups?project=${PROJECT}`)
      .then((r) => r.json()).catch(() => undefined);
    const probeIds = (probe?.items ?? probe?.groups ?? []).flatMap((g) => (g.sessions ?? []).map((s) => s.sessionId));
    console.log("[cold-start] 后端 /groups 行：", JSON.stringify(probeIds));
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e.message).slice(0, 160)));
    const consoleErrors = [];
    page.on("console", (m) => { const t = m.text(); if (t.includes("0045-打点")) consoleErrors.push("TRACE: " + t.slice(0, 500)); if (m.type() === "error") consoleErrors.push("console: " + m.text().slice(0, 160)); });
    const notFound = [];
    page.on("response", (r) => { if (r.status() >= 400) notFound.push(`${r.status()} ${new URL(r.url()).pathname}`); });

    // 冷启动：URL 不带 ?session=；lastAgent = architect（打开列表的人）
    await page.addInitScript(([id]) => { localStorage.setItem("lifeos.lastAgent", id); }, [OWNER]);
    /*
     * 预热（夹具稳定化）：先打一次 /api/entities，让 ensureOwnerEntity 的 owner 实体创建先完成——
     * 它内部是无条件 writeAgent（tmp 同名无进程隔离），页面并发请求会撞 rename 竞态 → 偊发 500。
     * 预热后页面请求走「已存在」路径，不再写。（500 本体是后端并发缺陷，登记后端单，本脚本只稳定化夹具。）
     */
    await fetch(`${instance.appUrl}/api/entities`).catch(() => {});
    await page.goto(instance.appUrl, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="groups-panel"]', { timeout: 30000 });
    // 给「自动打开最近活跃」留时间（它异步发生在列表渲染后）
    await page.waitForTimeout(3000);

    const childRow = page.locator(`[data-testid="${CHILD_ID}"]`);
    check("COLD-0 跨 Agent 子行出现在 architect 列表（夹具成立）", (await childRow.count()) === 1, `count=${await childRow.count()} rows=${JSON.stringify(await page.locator('[data-testid^="s-"]').evaluateAll((ns) => ns.map((n) => n.getAttribute("data-testid"))))} 面板文本=${(await page.locator('[data-testid="groups-panel"]').innerText().catch(() => "?")).replace(/\n/g, " | ").slice(0, 160)}`);

    console.log("HTTP>=400:", JSON.stringify(notFound));
    check("COLD-1 无任何 HTTP>=400（用错属主必然 404 四连）", notFound.length === 0, notFound.slice(0, 4).join(" | "));
    check("COLD-2 无 pageerror / console.error", pageErrors.length === 0 && consoleErrors.length === 0,
      [...pageErrors, ...consoleErrors].slice(0, 3).join(" | "));
    const bodyText = await page.evaluate(() => document.body.innerText);
    check("COLD-3 自动打开的就是属主 + 该会话（子会话标题在右栏会话头）",
      /子会话（执行方）/.test(bodyText), bodyText.includes("子会话") ? "标题可见" : bodyText.slice(0, 80));

    /* ── COLD-4（0045 T3 补充）：URL 直开变体 —— ?agent=A&session=<B 的会话>（三键可不一致）── */
    // :4636 修复后 URL 点名不走 earlyOpen（错属主风险），交给 :4740 的 target 判定 + α 属主反查。
    const page2 = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const nf2 = [];
    page2.on("response", (r) => { if (r.status() >= 400) nf2.push(`${r.status()} ${new URL(r.url()).pathname}`); });
    const ce2 = [];
    page2.on("console", (m) => { if (m.type() === "error") ce2.push(m.text().slice(0, 120)); });
    await page2.addInitScript(([id]) => { localStorage.setItem("lifeos.lastAgent", id); }, [OWNER]);
    await page2.goto(`${instance.appUrl}/?agent=${OWNER}&session=${CHILD_ID}`, { waitUntil: "domcontentloaded" });
    await page2.waitForSelector('[data-testid="groups-panel"]', { timeout: 30000 });
    await page2.waitForTimeout(3000);
    console.log("HTTP>=400 (URL):", JSON.stringify(nf2));
    check("COLD-4 URL 直开（agent=A, session=B 的子会话）→ 无 404、属主反查正确", nf2.length === 0, nf2.slice(0, 4).join(" | "));
    const body2 = await page2.evaluate(() => document.body.innerText);
    check("COLD-4b 打开的就是被点名的子会话", /子会话（执行方）/.test(body2), body2.includes("子会话") ? "标题可见" : body2.slice(0, 80));
    await page2.close();

    await browser.close();
  } finally {
    await instance.cleanup();
    console.log("[cold-start] 已清理（临时家目录已删除）");
  }
  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过（墙钟 ${((Date.now() - t0) / 1000) | 0}s）`);
  if (failed.length > 0) { console.error("失败项：", failed.map((item) => item.name).join("；")); process.exit(1); }
}

await main();
