#!/usr/bin/env node
/**
 * 会话树渲染契约（Task 0006 · D1 拍板「子树跟着根走」）。
 *
 * ## 为什么必须在浏览器里测（而不是只测纯函数）
 *
 * `treeOf()` 的 18 条用例证明"树排对了"，但**排对了不等于画对了**：
 * 缩进是不是真的生效、子行是不是落在父行下面、`data-tree-depth` 与几何是否一致 ——
 * 这三件只有渲染层能回答。而"我看不到渲染效果"正是前端最该补的盲区。
 *
 * ## 为什么用 route mock 注入 `parentSessionId`
 *
 * 后端（Task 0005）还没把 `parentSessionId` 带到行上（`src/session-rows.ts` 目前没有该字段）。
 * 渲染逻辑仍可验证：把接口响应里注入父指针即可（testing 2.20 的注入手法）。
 * 0005 合并后这条用例**不用改** —— 它测的是"给了父指针就按树画"，不是"后端有没有给"。
 *
 * ## 断言到几何（testing 2.15）
 *
 * 「缩进生效」= `child.left − parent.left === SESSION_TREE_INDENT`（16），
 * 且孙层再 +16。不断言 class、不断言颜色（那是视觉基线的事）。
 * 先断言"取到了 3 行"——0 个命中的断言是恒绿的假断言。
 *
 * 用法：APP_URL=http://localhost:5177 node frontend/test/session-tree.mjs
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(process.cwd(), "frontend/node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);
let playwright;
for (const c of CANDIDATES) {
  if (!existsSync(c)) continue;
  const m = await import(c);
  playwright = m.default ?? m;
  break;
}
if (playwright === undefined) throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=...");

/** 缩进常量从**实现**读（不在测试里写死第二份数）：layout.ts 是唯一来源。 */
const layoutSrc = readFileSync(join(process.cwd(), "frontend/src/design/layout.ts"), "utf8");
const INDENT = Number(/export const SESSION_TREE_INDENT = (\d+)/.exec(layoutSrc)?.[1]);
const MAX_LEVELS = Number(/export const SESSION_TREE_MAX_INDENT_LEVELS = (\d+)/.exec(layoutSrc)?.[1]);
if (!Number.isFinite(INDENT) || !Number.isFinite(MAX_LEVELS)) throw new Error("layout.ts 里读不到缩进常量");

const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok, detail });

const browser = await playwright.chromium.launch({
  headless: true, executablePath: playwright.chromium.executablePath(),
  args: ["--no-proxy-server", "--font-render-hinting=none", "--disable-lcd-text"],
});

const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });

/*
 * 注入父指针：按**当前列表顺序**取前 3 条，造 root → child → grandchild。
 * 用真实 id（不编 id），这样行真的会被渲染出来。
 */
let injected = { root: "", child: "", grand: "" };

/*
 * 夹具自造（testing 2.24「固定夹具」，不依赖这台机器的开发实例里恰好有几条会话）：
 * 用接口返回的第一条会话当**模板**，克隆出 3 条（换 id、换标题、时间用"现在 − N 分钟"），
 * 再给后两条注入父指针。这样换机器、换空家目录都能跑，且**不引入任何真实用户数据**。
 */
const cloneSession = (template, index) => {
  const at = new Date(Date.now() - (30 - index * 10) * 60_000).toISOString();
  /*
   * 三条各带一种 task 形态（F6 的三种分支一起测）：
   * 0 = 真实 feature（应显示）、1 = `f-default`（不显示）、2 = 没有 task（不显示）。
   */
  const task = index === 2 ? null : {
    id: "0006", title: "树夹具任务", status: "进行中", type: "development",
    featureId: index === 0 ? "f-tree-fixture" : "f-default",
  };
  return {
    ...template,
    sessionId: `tree-fixture-0000-4000-8000-00000000000${index}`,
    title: { raw: `树夹具 ${index}`, display: `树夹具 ${index}` },
    time: { ...template.time, lastActivityAt: at, createdAt: at },
    task,
    peer: null,
    activity: { state: "idle" },
    isDefault: false,
  };
};
const injectInto = (sessions) => {
  const template = sessions[0];
  if (template === undefined) return false;
  const [root, child, grand] = [0, 1, 2].map((i) => cloneSession(template, i));
  child.parentSessionId = root.sessionId;
  grand.parentSessionId = child.sessionId;
  sessions.length = 0;
  sessions.push(root, child, grand);
  injected = { root: root.sessionId, child: child.sessionId, grand: grand.sessionId };
  return true;
};
// 列表的真实来源是 groups（`{items:[{project, sessions}]}`），不是 sessions —— 注入必须先对准它，
// 否则父指针永远注不进去，用例会在"0 个命中"上空转（testing 2.26 的教训）。
await page.route("**/groups", async (route) => {
  const response = await route.fetch();
  const body = await response.json();
  for (const group of body.items ?? []) {
    if (injectInto(group.sessions ?? [])) break;
  }
  await route.fulfill({ response, body: JSON.stringify(body) });
});
await page.goto(`${APP_URL}/`, { waitUntil: "networkidle" });
await page.waitForSelector('[data-shot-mask="session-rows"] [data-tree-depth]', { timeout: 15000 });
await page.waitForTimeout(300);

const measured = await page.evaluate(() => {
  const box = document.querySelector('[data-shot-mask="session-rows"]');
  if (box === null) return { rows: 0 };
  const rows = [...box.querySelectorAll("[data-tree-depth]")].map((el) => {
    // 结构：wrapper[data-tree-depth] > 行根[data-testid] > [role=button, 状态/动作槽]
    const rowRoot = el.querySelector("[data-testid]");
    return {
      depth: Number(el.getAttribute("data-tree-depth")),
      /*
       * 量**行根**的左缘，不是 wrapper 的：缩进是 wrapper 的 `padding-left`，
       * 它移动的是内容（行根与它的悬停底），wrapper 自己的盒子不动。
       * 量错对象会得到 Δ=0 的假红（2026-12-08 实测过一次）。
       */
      left: rowRoot === null
        ? Math.round(el.getBoundingClientRect().left)
        : Math.round(rowRoot.getBoundingClientRect().left),
      wrapperLeft: Math.round(el.getBoundingClientRect().left),
      testid: rowRoot === null ? null : rowRoot.getAttribute("data-testid"),
      borderLeft: parseFloat(getComputedStyle(el).borderLeftWidth) || 0,
    };
  });
  return { rows: rows.length, list: rows };
});

check("注入后列表里有行（0 个命中 = 没测）", measured.rows >= 3, `rows=${measured.rows}`);

const list = measured.list ?? [];
const byId = new Map(list.map((r) => [r.testid, r]));
const root = byId.get(injected.root);
const child = byId.get(injected.child);
const grand = byId.get(injected.grand);

check("三行都在（root / child / grandchild 都渲染出来了）",
  root !== undefined && child !== undefined && grand !== undefined,
  `root=${root !== undefined} child=${child !== undefined} grand=${grand !== undefined} id=${JSON.stringify(injected)}`);

if (root !== undefined && child !== undefined && grand !== undefined) {
  check("根行 depth=0", root.depth === 0, `depth=${root.depth}`);
  /*
   * 几何关系（按**真实结构**写，不是按直觉写）：
   * 所有行是**兄弟**（同一个桶里的兄弟 wrapper），层级只靠 `padding-left = depth × 步长` 表达，
   * 而每条非根行各自有**一条 1px 竖线**（border 计入盒子内边距）。
   * 所以：Δleft(depth) = depth × SESSION_TREE_INDENT + 1（竖线），**不是逐层累加**。
   * 2026-12-08 实测过：按"逐层累加"写会得到 33 vs 34 的假红。
   */
  check(`子行 depth=1，内缩 ${INDENT + 1}px（${INDENT} 步长 + ${child.borderLeft}px 竖线）`,
    child.depth === 1 && child.left - root.left === INDENT + child.borderLeft,
    `depth=${child.depth} Δleft=${child.left - root.left}px（期望 ${INDENT + child.borderLeft}）`);
  check(`孙行 depth=2，内缩 ${INDENT * 2 + 1}px（2×步长 + 竖线，兄弟结构不累加）`,
    grand.depth === 2 && grand.left - root.left === INDENT * 2 + grand.borderLeft,
    `depth=${grand.depth} Δleft=${grand.left - root.left}px（期望 ${INDENT * 2 + grand.borderLeft}）`);
  check("缩进来自 wrapper 的 padding（内容左移、行宽变窄），不是 margin 撑破容器",
    child.wrapperLeft === root.wrapperLeft && child.left > child.wrapperLeft,
    `wrapperLeft=${child.wrapperLeft} rowLeft=${child.left}`);
  check("子行有层级竖线（border-left），根行没有",
    child.borderLeft > 0 && root.borderLeft === 0,
    `child=${child.borderLeft}px root=${root.borderLeft}px`);
  check("子行仍在行的矩形内（没有横向溢出）",
    child.left >= root.left && grand.left >= child.left,
    `root=${root.left} child=${child.left} grand=${grand.left}`);
}

/* ── F6：行上显示 feature（`f-default` 不显示、没有 task 不显示） ── */
const features = await page.evaluate(() => {
  const box = document.querySelector('[data-shot-mask="session-rows"]');
  if (box === null) return { rows: 0 };
  const rows = [...box.querySelectorAll("[data-tree-depth]")].map((el) => ({
    testid: el.querySelector("[data-testid]")?.getAttribute("data-testid") ?? null,
    chips: [...el.querySelectorAll("[data-feature-id]")].map((chip) => chip.getAttribute("data-feature-id")),
  }));
  return { rows: rows.length, list: rows };
});
check("F6 前置：有行可查（0 个命中 = 没测）", features.rows >= 3, `rows=${features.rows}`);
const byRow = new Map((features.list ?? []).map((r) => [r.testid, r.chips]));
check("F6：有 feature 的行显示它（注入 f-tree-fixture → 行上出现该 chip）",
  (byRow.get(injected.root) ?? []).includes("f-tree-fixture"),
  `root chips=${JSON.stringify(byRow.get(injected.root))}`);
check("F6：`f-default` 不显示（没有需求归属，显示是噪音）",
  (byRow.get(injected.child) ?? []).length === 0,
  `child chips=${JSON.stringify(byRow.get(injected.child))}`);
check("F6：没有 task 的行不显示 feature",
  (byRow.get(injected.grand) ?? []).length === 0,
  `grand chips=${JSON.stringify(byRow.get(injected.grand))}`);

/* 桶计数 = 会话行数（不是 entry 数）：一棵 3 行的树必须报 3，否则用户以为丢了两条 */
const bucketCount = await page.evaluate(() => {
  const counter = document.querySelector('[data-testid="date-bucket-count"]');
  return counter === null ? null : Number((counter.textContent ?? "").trim());
});
check("桶计数按会话行数算（3 行的树报 3，不是 1）", bucketCount === 3, `count=${bucketCount}`);

/*
 * 截图（人眼确认用）：徽标的**形状**类问题断言不出来，但用户一眼能看出。
 * 存进 `.visual-matrix-shots/`（gitignore），不占基线。
 */
await page.screenshot({ path: join(process.cwd(), ".visual-matrix-shots", "session-tree.png"), fullPage: false }).catch(() => {});

await browser.close();

for (const r of results) console.log(`${r.ok ? "✔" : "✖"} ${r.name}${r.detail === "" ? "" : `  → ${r.detail}`}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} 通过${failed > 0 ? `；${failed} 项失败` : ""}`);
process.exit(failed === 0 ? 0 : 1);
