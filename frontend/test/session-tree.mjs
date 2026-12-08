#!/usr/bin/env node
/**
 * 会话树渲染契约（Task 0006 · D1 拍板「子树跟着根走」）。
 *
 * ## 为什么必须在浏览器里测（而不是只测纯函数）
 *
 * `treeOf()` 的用例证明"树排对了"，但**排对了不等于画对了**：
 * 缩进是不是真的生效、子行是不是落在父行下面、`data-tree-depth` 与几何是否一致、
 * 跨 Agent 行点开是不是打到**所有者**的端点 —— 这些只有渲染层能回答。
 * 而"我看不到渲染效果"正是前端最该补的盲区。
 *
 * ## 为什么用 route mock 注入字段
 *
 * 后端（Task 0005）的跨 Agent 子树字段（`agentId` / `parentSessionId` / `unreachable` / `featureId`）
 * 在合并前可能缺；渲染逻辑仍可验证：把接口响应里注入即可（testing 2.20 的注入手法）。
 * 0005 合并后这些用例**不用改** —— 它们测的是"给了字段就按约定画"，不是"后端有没有给"。
 *
 * ## 断言到几何与真实请求（testing 2.15）
 *
 * 「缩进生效」= 子行根左缘 − 父行根左缘 === SESSION_TREE_INDENT + 竖线；
 * 「点得开」= 真的发出了 `GET /api/agents/<所有者>/sessions/<子>`（reviewer 报的 P0 就是这条 404）。
 * 先断言"取到了 N 行"——0 个命中的断言是恒绿的假断言。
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

/* ───────────────────────── 夹具（一次装齐，别分批注册 route） ─────────────────────────
 *
 * Playwright 的 route 是 **LIFO**：后注册的先生效，且它会 `route.fetch()` 到**真实**响应，
 * 于是"分批注册"等于把前一批夹具覆盖掉（本次实测踩过：第二次注册后子行直接消失，
 * 用例卡在 waitForSelector 30 秒）。
 *
 * 所以：**一个** `/groups` 处理器装全部夹具。
 * 夹具形状按 0005 的跨 Agent 子树契约：
 * - `parentSessionId`（建树用）
 * - `agentId`（所有者，点开时拼 URL；**不参与建树**）
 * - `unreachable`（降级行的一句话原因）
 * - `task.featureId`（F6）
 */
const ROOT_ID = "tree-fixture-0000-4000-8000-000000000000";
const CHILD_ID = "tree-fixture-0000-4000-8000-000000000001";
const GRAND_ID = "tree-fixture-0000-4000-8000-000000000002";
const DEGRADED_ID = "tree-degraded-0000-4000-8000-000000000009";
const OTHER_AGENT = "other-agent";
const DEGRADED_REASON = `这条子会话（${OTHER_AGENT}）取不到：会话文件已被删除，或该 Agent 已归档`;

const cloneSession = (template, index) => {
  /*
   * 时间安排是**用例语义的一部分**：child 必须是最新一条（-1 分钟），
   * 因为 reviewer 报的场景正是"刚派活的子会话恰恰是最新一条" → 点助手「接着聊」会直接撞上它。
   * 若 child 不是最新，这条用例会去开别的行，看起来仍是绿的（假绿）。
   */
  const minutesAgo = [30, 1, 20][index];
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  /* 三条各带一种 task 形态（F6 三分支一起测；Task 0009 起更细）：
     0 真实 feature（有 title）、1 `f-default`（前端显示「默认」）、2 没有 task。 */
  const task = index === 2 ? null : {
    id: "0006", title: "树夹具任务", status: "进行中", type: "development",
    featureId: index === 0 ? "f-tree-fixture" : "f-default",
    ...(index === 0 ? { featureTitle: "树夹具需求" } : {}),
  };
  return {
    ...template,
    sessionId: [ROOT_ID, CHILD_ID, GRAND_ID][index],
    title: { raw: `树夹具 ${index}`, display: `树夹具 ${index}` },
    time: { ...template.time, lastActivityAt: at, createdAt: at },
    task, peer: null, activity: { state: "idle" }, isDefault: false,
  };
};

const isEmptyCounts = { user: 0, assistant: 0, toolResult: 0, system: 0, total: 0 };
const degradedRowOf = (template) => {
  /* 降级行放到最旧：它不能被"接着聊"选中，否则那条用例测不到「跨 Agent 子行是最新一条」这个场景。 */
  const at = new Date(Date.now() - 40 * 60_000).toISOString();
  return {
    ...template,
    sessionId: DEGRADED_ID,
    title: { raw: "", display: "" },
    /* 0005 的旧形状用空串冒充项目：前端**不得依赖**它（P2） */
    project: { id: "", name: "" },
    task: null, peer: null, counts: isEmptyCounts,
    time: { createdAt: at, lastActivityAt: at, fileModifiedAt: at },
    activity: { state: "idle" }, isDefault: false,
    parentSessionId: ROOT_ID,
    agentId: OTHER_AGENT,
    unreachable: DEGRADED_REASON,
  };
};

await page.route("**/groups", async (route) => {
  const response = await route.fetch();
  const body = await response.json();
  const group = (body.items ?? [])[0];
  const template = group?.sessions?.[0];
  if (group !== undefined && template !== undefined) {
    const [root, child, grand] = [0, 1, 2].map((i) => cloneSession(template, i));
    child.parentSessionId = root.sessionId;
    child.agentId = OTHER_AGENT;          // ← P0：这一行属于别的 Agent
    grand.parentSessionId = child.sessionId;
    /* 输入顺序即渲染顺序（树的顶层序 = 入参序） */
    group.sessions = [root, child, grand, degradedRowOf(template)];
  }
  await route.fulfill({ response, body: JSON.stringify(body) });
});

/* 记录所有"读某个会话"的请求 URL（P0 直接验这个，而不是验代码里换了变量） */
const sessionRequests = [];
page.on("request", (request) => {
  const url = request.url();
  if (url.includes("/api/agents/") && url.includes("/sessions/")) sessionRequests.push(url);
});


/*
 * **先证明测量通道在工作，再测行为**（reviewer 第 6 轮补充；与 testing 2.26 同族）。
 *
 * 为什么必须有：`page.on("request")` 是带 filter 的捕获器。若 filter 写错、或注册晚于导航，
 * `sessionRequests` 会**恒为 0** —— 此时负断言（"不得出现某请求"）**恒真**，
 * 整个 P0/P1 用例就在"什么都没抓到"的情况下报绿。这是标准的假绿形态。
 *
 * 做法：清空后**主动发一条已知请求**（故意用能匹配 filter 的 URL，服务器会 404，但我们只要"被抓到"），
 * 断言它真的进了数组。用固定 URL 而不是"靠页面加载碰巧抓到"，是因为后者依赖自动打开会话的行为，
 * 换台机器/换个状态就可能 0 条——那时红的原因会指向错误的地方。
 */
async function assertCapturerWorks(label) {
  /*
   * ① 点击前**累计**已抓到至少一条（reviewer 第 7 轮指定的判据形式）：
   * 它证明的是“页面加载阶段真的流过 sessions 请求、且我看见了”——最贴近“点击前”这个时间点。
   * 放在清空之前，所以看的是**页面自己**产生的真实流量，不是我们造的。
   */
  check(`${label}：捕获器有效（点击前已抓到至少一条 sessions 请求；0 条 = 测量通道坏了）`,
    sessionRequests.length >= 1, `captured=${sessionRequests.length}`);

  /*
   * ② 再主动发一条已知请求（更强的形式，不受“页面碰巧有流量”影响）。
   * ①和②一起：①管“真的看见了页面的真实流量”，②管“filter 与注册时机确实在工作”。
   */
  sessionRequests.length = 0;
  await page.evaluate(() => fetch("/api/agents/__capture-canary__/sessions/__capture-canary__").catch(() => undefined));
  await page.waitForTimeout(200);
  const captured = sessionRequests.length;
  check(`${label}：捕获器有效（发一条已知请求必须被抓到；捕获 0 条 = 测量通道坏了，负断言会恒真）`,
    captured > 0, `captured=${captured}`);
  sessionRequests.length = 0;   // 清掉 canary，不污染后面的断言
}

await page.goto(`${APP_URL}/`, { waitUntil: "networkidle" });
await page.waitForSelector('[data-shot-mask="session-rows"] [data-tree-depth]', { timeout: 15000 });
await page.waitForTimeout(300);

const measured = await page.evaluate(() => {
  const box = document.querySelector('[data-shot-mask="session-rows"]');
  if (box === null) return { rows: 0, list: [] };
  const rows = [...box.querySelectorAll("[data-tree-depth]")].map((el) => {
    /* 结构：wrapper[data-tree-depth] > 行根[data-testid] > [role=button, 状态/动作槽] */
    const rowRoot = el.querySelector("[data-testid]");
    return {
      depth: Number(el.getAttribute("data-tree-depth")),
      left: rowRoot === null
        ? Math.round(el.getBoundingClientRect().left)
        : Math.round(rowRoot.getBoundingClientRect().left),
      wrapperLeft: Math.round(el.getBoundingClientRect().left),
      testid: rowRoot === null ? null : rowRoot.getAttribute("data-testid"),
      borderLeft: parseFloat(getComputedStyle(el).borderLeftWidth) || 0,
      unreachable: el.hasAttribute("data-unreachable"),
      text: (el.textContent ?? "").trim(),
      clickable: el.querySelector('[role="button"]') !== null,
      height: Math.round(el.getBoundingClientRect().height),
    };
  });
  return { rows: rows.length, list: rows };
});

check("夹具注入成功：列表里至少有 4 行（0 个命中 = 没测）", measured.rows >= 4, `rows=${measured.rows}`);

const list = measured.list ?? [];
const byId = new Map(list.map((r) => [r.testid, r]));
const root = byId.get(ROOT_ID);
const child = byId.get(CHILD_ID);
const grand = byId.get(GRAND_ID);
const degraded = byId.get(DEGRADED_ID);

check("三行树都渲染出来了（root / child / grandchild）",
  root !== undefined && child !== undefined && grand !== undefined,
  `root=${root !== undefined} child=${child !== undefined} grand=${grand !== undefined}`);

if (root !== undefined && child !== undefined && grand !== undefined) {
  check("根行 depth=0", root.depth === 0, `depth=${root.depth}`);
  /*
   * 几何关系（按**真实结构**写）：所有行是**兄弟**，层级只靠 `padding-left = depth × 步长` 表达，
   * 而每条非根行各自有**一条 1px 竖线**（border 计入内边距）。
   * 所以 Δleft(depth) = depth × SESSION_TREE_INDENT + 1，**不是逐层累加**（实测过 33 vs 34 的假红）。
   */
  check(`子行 depth=1，内缩 ${INDENT + 1}px（${INDENT} 步长 + ${child.borderLeft}px 竖线）`,
    child.depth === 1 && child.left - root.left === INDENT + child.borderLeft,
    `depth=${child.depth} Δleft=${child.left - root.left}px`);
  check(`孙行 depth=2，内缩 ${INDENT * 2 + 1}px（2×步长 + 竖线，兄弟结构不累加）`,
    grand.depth === 2 && grand.left - root.left === INDENT * 2 + grand.borderLeft,
    `depth=${grand.depth} Δleft=${grand.left - root.left}px`);
  check("缩进来自 wrapper 的 padding（内容左移、行宽变窄），不是 margin 撑破容器",
    child.wrapperLeft === root.wrapperLeft && child.left > child.wrapperLeft,
    `wrapperLeft=${child.wrapperLeft} rowLeft=${child.left}`);
  check("子行有层级竖线（border-left），根行没有",
    child.borderLeft > 0 && root.borderLeft === 0,
    `child=${child.borderLeft}px root=${root.borderLeft}px`);
}

/* ── F6：行上显示 feature（Task 0009：f-default 显式「默认」、有名字不用裸 id、没 task 不显示） ── */
const features = await page.evaluate(() => {
  const box = document.querySelector('[data-shot-mask="session-rows"]');
  if (box === null) return { list: [] };
  return {
    list: [...box.querySelectorAll("[data-tree-depth]")].map((el) => ({
      testid: el.querySelector("[data-testid]")?.getAttribute("data-testid") ?? null,
      chips: [...el.querySelectorAll("[data-feature-id]")].map((chip) => ({
        featureId: chip.getAttribute("data-feature-id"),
        text: (chip.textContent ?? "").trim(),
        title: chip.getAttribute("title") ?? "",
      })),
    })),
  };
});
const byRow = new Map((features.list ?? []).map((r) => [r.testid, r.chips]));
const rootChip = (byRow.get(ROOT_ID) ?? [])[0];
const childChip = (byRow.get(CHILD_ID) ?? [])[0];
check("F6：有 featureTitle 的行显示**名字**（不是裸 id）",
  rootChip !== undefined && rootChip.text === "树夹具需求" && rootChip.featureId === "f-tree-fixture",
  `root chip=${JSON.stringify(byRow.get(ROOT_ID))}`);
check("F6：悬停 title 保留完整信息（名字 + id）",
  rootChip?.title === "所属需求：树夹具需求（f-tree-fixture）", `title=${rootChip?.title}`);
check("F6：`f-default` 显式显示「默认」（不再隐藏）",
  childChip !== undefined && childChip.text === "默认" && childChip.featureId === "f-default",
  `child chip=${JSON.stringify(byRow.get(CHILD_ID))}`);
check("F6：没有 task 的行不显示 feature", (byRow.get(GRAND_ID) ?? []).length === 0,
  `grand chips=${JSON.stringify(byRow.get(GRAND_ID))}`);

/* 桶计数 = 会话行数（不是 entry 数）：4 行必须报 4，否则用户以为丢了行 */
const bucketCount = await page.evaluate(() => {
  const counter = document.querySelector('[data-testid="date-bucket-count"]');
  return counter === null ? null : Number((counter.textContent ?? "").trim());
});
check("桶计数按会话行数算（4 行报 4，不是 2 棵树）", bucketCount === 4, `count=${bucketCount}`);

/* ── P0：跨 Agent 子行必须用**所有者**拼 URL ── */
if (child !== undefined) {
  await assertCapturerWorks("P0");
  await page.click(`[data-testid="${CHILD_ID}"] [role="button"]`);
  await page.waitForTimeout(900);
  const ownerHit = sessionRequests.find((u) => u.includes(`/api/agents/${OTHER_AGENT}/sessions/${CHILD_ID}`));
  const selfHit = sessionRequests.find((u) => !u.includes(OTHER_AGENT) && u.includes(CHILD_ID));
  check("P0：点跨 Agent 子行，请求打到**所有者** Agent（不是当前 Agent）", ownerHit !== undefined,
    `requests=${JSON.stringify(sessionRequests.slice(0, 4))}`);
  check("P0：没有一条请求拿当前 Agent 去取外来会话（那会 404）", selfHit === undefined,
    selfHit === undefined ? "ok" : `错误请求=${selfHit}`);
} else {
  check("P0：子行没渲染出来，无法验证点击（红）", false, "child row missing");
}

/* ── P1：降级行（row.unreachable）显示原因、不隐藏、不可点；P2：项目段不拿空串冒充 ── */
check("P1：降级行确实渲染出来了（不隐藏）",
  degraded !== undefined && degraded.height > 0, JSON.stringify(degraded));
if (degraded !== undefined) {
  check("P1：降级行显示后端给的原因（不是一行空白）", degraded.text.includes("取不到"),
    `text=${degraded.text.slice(0, 80)}`);
  check("P1：降级行不可点（点下去只会 404）", degraded.clickable === false, `clickable=${degraded.clickable}`);
  check("P2：project 是空串时不显示项目段（不拿空名冒充）",
    !degraded.text.includes("未命名") && !degraded.text.includes("·  "), `text=${degraded.text.slice(0, 80)}`);
  check("降级行仍按树序缩进（它挂在根下面，不是飘到顶层）",
    degraded.depth === 1, `depth=${degraded.depth}`);
}

/* ── P1（reviewer 新开）：点助手「接着聊」也必须打向**行属主** ── */
{
  /*
   * 场景：列表里**最新一条**是跨 Agent 子行（夹具里 child 的 lastActivityAt 最近），
   * 用户点助手行 = “切到这个 Agent + 打开上次会话”。
   * 旧实现 `pickLatest(...)?.sessionId` 只看 id、不看属主 → 打向当前 Agent → 404。
   *
   * 负断言（与 P0 的正断言配对）：**不得**出现「当前 Agent + 外来会话」的读请求。
   * 先把 localStorage 清掉：否则上一次跑留下的 remembered 会让路径变得不确定。
   */
  await page.evaluate(() => { try { localStorage.clear(); } catch { /* 隐私模式 */ } });
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector('[data-shot-mask="agent-rows"] [role="button"]', { timeout: 15000 });
  await page.waitForTimeout(300);
  await assertCapturerWorks("P1");
  await page.locator('[data-shot-mask="agent-rows"] [role="button"]').first().click();
  await page.waitForTimeout(1200);

  /*
   * 正断言同时锁三件：**路由 + 作用域 + 对象 id**（reviewer P2-3）。
   * 写成单个 `includes(完整路径)` 而不是 `includes(/sessions/) && includes(CHILD_ID)`：
   * 后者能匹配 `/sessions/别的 id?x=CHILD_ID` 这种拼凑；前者只认“该 Agent 目录下、就是这一条”。
   * 为什么必须锁 id：不锁的话 `pickLatest` 挑到**另一条**外来会话也照样绿——
   * 而那正是本轮在修的“挑错了哪一条”问题。
   */
  const openedOwner = sessionRequests.find((u) => u.includes(`/api/agents/${OTHER_AGENT}/sessions/${CHILD_ID}`));
  const openedSelf = sessionRequests.find((u) => u.includes("/api/agents/") && !u.includes(OTHER_AGENT) && u.includes(CHILD_ID));
  check("P1：点助手「接着聊」时，最新一条是跨 Agent 子行 → 请求打向它的属主",
    openedOwner !== undefined, `requests=${JSON.stringify(sessionRequests.slice(0, 4))}`);
  check("P1（负断言）：不得出现「当前 Agent + 外来会话」的请求（那会 404）",
    openedSelf === undefined, openedSelf === undefined ? "ok" : `错误请求=${openedSelf}`);
}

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
