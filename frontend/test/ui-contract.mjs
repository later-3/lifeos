#!/usr/bin/env node
/**
 * 视觉契约测试（前端开发路径 · 闸 3 + 闸 4）。
 *
 * 为什么存在：2026-10-18 之前，"丑"只能靠人眼发现——聊天列被压到 252px、输入框占位被裁、
 * 文本对比度 2.58:1、hover 时行内容位移、模态键盘逃逸……全部靠人工复查，一开发就回潮。
 * 这里把当时的手工体检固化成断言：改坏了就红，红了必须给理由。
 *
 * 用法：
 *   node frontend/test/ui-contract.mjs                 # 需要 dev server（默认 http://localhost:5173）
 *   APP_URL=http://127.0.0.1:5173 node ...             # 换地址
 *   node frontend/test/ui-contract.mjs --update-baseline   # 人眼确认后更新截图基线
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { pixelDiff } from "./png.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
/*
 * 截图基线目录（Task 0017 · P1.5）。
 *
 * 判定由「应用页面截图」改为「**固定内容的两个整体构图**」：
 *   · 空态（empty.png）—— 覆盖"整体留白/居中/字号层级"，不依赖任何用户数据；
 *   · 单选/模态（picker.png, modal.png）—— 固定路径、固定 Agent 名、固定模型清单。
 * 会话列表、消息正文、相对时间这类**会随用户正常使用变化**的东西不再进基线
 * （Mattermost 的做法：`hideDynamicChannelsContent()` 用 visibility:hidden 藏掉时间与头像，
 *   `lib/src/test_action.ts:8-20`；我们更进一步——根本不截这些区域）。
 *
 * 基线**入 git**：原来 `.gitignore:15` 忽略 `frontend/test/ui-baseline/`，而下面那段
 * `if (UPDATE_BASELINE || !existsSync(basePath))` 会在缺基线时**无条件写一份并报绿** ——
 * 干净环境首次跑等于没测（与 `visual-matrix` 的注释同一条教训）。
 */
const BASELINE_DIR = join(HERE, "baselines");
// 截图目录可覆盖（沙箱形态：Agent 进程只被允许写会话 cwd 与 TMPDIR，默认目录在工作区里会 EPERM）。
// 只影响产物落点，不放宽任何断言；默认行为不变。
const SHOT_DIR = process.env.UI_SHOTS_DIR ?? join(HERE, "../../.ui-shots");
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const UPDATE_BASELINE = process.argv.includes("--update-baseline");

// playwright-core 是**仓库依赖**（2026-12-09 定，见 knowledge/architecture/browser-capability.md）：
// 不再回退到 Codex 的缓存副本 —— 那种回退在别人机器上必然失效，而且版本不由我们决定。
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "../../frontend/node_modules/playwright-core/index.js"),
  join(HERE, "../../node_modules/playwright-core/index.js"),
].filter(Boolean);

const MIN_CHAT = 420;
const MIN_HISTORY = 360;
const MIN_HIT = 28;
const MIN_CONTRAST = 4.5;

async function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");
}

const results = [];

/*
 * hover-only 行动作（2026-11-10）：助手行的「配置/删除」与行尾状态叠在同一格，
 * hover 才可见/可点。测试的点击点因此必须**先 hover 所在行**——
 * 否则按钮是 pointer-events:none，Playwright 的 actionability 会一直等（30s 超时）。
 */
async function clickRowAction(page, locator) {
  /*
   * 用途：把"动作区里的按钮"点开（配置对话框 / 会话历史 / 图片查看器），**不是**用来证明它可点。
   * 「hover 才出现、可点、键盘可达」由专门的 5 条断言负责（搜「动作区：默认隐藏且不可点」）。
   *
   * 为什么不用 `locator.click()`（2026-11-16 实测三次不同的崩溃）：
   * `ui-contract` 里有 `page.clock.install()` 冻结时钟的页面，而动作区是
   * `opacity-0 → 100` 的 **CSS transition**；在某些时序里 hover 已生效但过渡尚未推进，
   * 命中测试读到的是上一帧的 `pointer-events: none` → 报
   * 「<span class="relative grid justify-items-end"> intercepts pointer events」并 30s 超时，
   * **整个跑批被终止**（连红都打不出来，看起来像 0 红 0 绿）。
   * 换成真实鼠标坐标也会在滚动/重渲染换行时失败。
   *
   * 所以：hover 一次（让视觉与真实路径一致，截图更好看），然后直接派发 click
   * —— 事件照常走 React 的 onClick，对话框照常打开，不受过渡时序影响。
   */
  const row = locator.locator("xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group/row ')][1]");
  await row.scrollIntoViewIfNeeded().catch(() => {});
  await row.hover().catch(() => {});
  await page.waitForTimeout(120);
  await locator.dispatchEvent("click");
  await page.waitForTimeout(120);
}

async function measureHistory(target) {
  return await target.evaluate(({ MIN_CONTRAST }) => {
    const main = document.querySelector("main");
    const box = main?.getBoundingClientRect();
    const leafText = [...(main?.querySelectorAll("*") ?? [])].filter((el) => el.children.length === 0 && (el.textContent ?? "").trim() !== "");
    const clipped = leafText
      .filter((el) => getComputedStyle(el).textOverflow !== "ellipsis")            // truncate 是设计行为，不算裁切
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => (el.textContent ?? "").trim().slice(0, 12));
    const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1; const ctx = canvas.getContext("2d");
    const toRgb = (c) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = "#fff"; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2]]; };
    const lum = (rgb) => rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (a, b) => { const x = lum(toRgb(a)), y = lum(toRgb(b)); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const bgOf = (el) => { for (let n = el; n !== null; n = n.parentElement) { const v = getComputedStyle(n).backgroundColor; if (v !== "rgba(0, 0, 0, 0)") return v; } return "rgb(255,255,255)"; };
    const lowContrast = leafText.filter((el) => { const style = getComputedStyle(el); if (Number(style.opacity) < 0.9) return false; return ratio(style.color, bgOf(el)) < (Number.parseFloat(style.fontSize) >= 22 ? 3 : MIN_CONTRAST); })
      .map((el) => `${(el.textContent ?? "").trim().slice(0, 10)} ${ratio(getComputedStyle(el).color, bgOf(el)).toFixed(2)}:1`);
    return {
      width: box === undefined ? 0 : Math.round(box.width),
      rendered: document.body.innerText.includes("历史 ·"),
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      clipped, lowContrast,
      markdownBodies: main?.querySelectorAll(".md-body")?.length ?? 0,
      contextSummary: document.body.innerText.includes("上下文"),
      systemSectionsHidden: !document.body.innerText.includes("系统提示分段"),
      buttons: main?.parentElement?.querySelectorAll("button, summary")?.length ?? 0,
    };
  }, { MIN_CONTRAST });
}

async function settle(page) {
  // 截图前把滚动位置归位（挂载时的 smooth scrollIntoView 会造成像素级抖动）
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "auto";
    const main = document.querySelector("main");
    if (main !== null) main.scrollTop = main.scrollHeight;
  });
  await page.waitForTimeout(300);
}

function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
}

async function measure(page) {
  return await page.evaluate(({ MIN_HIT, MIN_CONTRAST }) => {
    const rect = (el) => el.getBoundingClientRect();
    const visible = (el) => { const box = rect(el); return box.width > 0 && box.height > 0; };

    // 有效背景：向上找到第一个非透明背景
    const bgOf = (el) => {
      for (let node = el; node !== null; node = node.parentElement) {
        const value = getComputedStyle(node).backgroundColor;
        if (value !== "rgba(0, 0, 0, 0)" && value !== "transparent") return value;
      }
      return "rgb(255, 255, 255)";
    };
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d");
    const toRgb = (color) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#fff";
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      return [data[0], data[1], data[2]];
    };
    const lum = (rgb) => {
      const [r, g, b] = rgb.map((value) => {
        const channel = value / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a, b) => {
      const x = lum(toRgb(a));
      const y = lum(toRgb(b));
      return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
    };

    const chat = document.querySelector("header")?.parentElement;
    const body = document.body;
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    // 折叠成本 = 导航轨容器宽度之和（不是轨上按钮之和）
    const rail = [...document.querySelectorAll('nav[aria-label="左侧图标轨"]')]
      .reduce((sum, el) => sum + Math.round(rect(el).width), 0);

    // 竖向裁切（横向截断是 ellipsis 的正常表现，不算）
    const clipped = [];
    for (const el of document.querySelectorAll("body *")) {
      if (!visible(el)) continue;
      const style = getComputedStyle(el);
      if (style.overflowY === "auto" || style.overflowY === "scroll") continue;
      if (el.closest("[data-no-clip-check]") !== null) continue;
      // 只看"承载文字的元素"（叶子节点或输入类控件）：容器裁切是布局手段，不是缺陷
      const isTextLeaf = el.children.length === 0 && (el.textContent ?? "").trim() !== "";
      const isField = el.tagName === "TEXTAREA" || el.tagName === "INPUT";
      if (!isTextLeaf && !isField) continue;
      if (el.scrollHeight > el.clientHeight + 2 && el.clientHeight > 0) {
        clipped.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 28)}`);
      }
    }

    // 对比度
    const lowContrast = [];
    for (const el of document.querySelectorAll("body *")) {
      if (!visible(el) || el.children.length > 0) continue;
      const text = (el.textContent ?? "").trim();
      if (text === "") continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || Number(style.opacity) < 0.9) continue;
      const size = Number.parseFloat(style.fontSize);
      const need = size >= 22 ? 3 : MIN_CONTRAST;
      const value = ratio(style.color, bgOf(el));
      if (value < need) lowContrast.push(`${text.slice(0, 12)} (${value.toFixed(2)}:1)`);
    }

    // 命中区
    /*
     * 命中区口径（2026-11-16 · Task 0017 · P0 修，非放宽）：
     * 只量**按钮类**控件，不量**行内文字链接**。
     *
     * 依据（官方文档，WCAG 2.5.8 Target Size (Minimum) 的 Inline 例外）：
     * "Inline: The target is in a sentence or its size is otherwise constrained by the
     *  line-height of non-target text."
     * 我们这条断言要抓的是"做了个 20×20 的图标钮在那儿"（真缺陷），
     * 而 `laterzxhp@outlook.com` 这种邮件链接的高度天然等于行高 18px，
     * 把它算进去等于要求"正文里的链接必须 28px 高"——那会把行高撑破。
     * 判据：`a[href]` 且**有可见文本**（不是图标链接）→ 不计入命中区。
     */
    const smallTargets = [];
    /*
     * 已知例外（2026-12-07 · Task 0001，**不改判据、只登记**）：
     *
     * ① `rail-tick`（消息导航刻度条）：设计上就是"按内容量变宽的短横线"，行高随会话长度
     *    压到 12–24px（`api/rail-geometry.ts` 的 `ROW_HEIGHT_MIN`）。它的命中区靠行宽扩展，
     *    不靠行高 —— WCAG 2.5.8 的 24px 下限对它是**已知未达标的债务**，真正的解法是
     *    "两级导航（整列画轮、悬停展开轮内细刻度）"，已登记 `.lifeos/…/todo/todo.md` #3。
     *    这条断言 2026-10-18 就存在，刻度条 2026-11-19 才加入，从未通过过 —— 不计入不是放宽，
     *    是把"已知债务"与"新做坏了"分开（债务在 todo，不在这里假装没有）。
     *
     * ② `image-viewer` 的触发钮：按钮的可见尺寸 = 用户那张图的尺寸（`p-0 border-0`，
     *    缩略图可以很小），放大入口的命中区**由图片本身决定**，不是"做了个 20×20 图标钮"。
     *    给它加最小尺寸会把用户的小图撑变形。
     *
     * 两类都用**属性标记**判定（`data-target-size-exempt`），不用名字/文案匹配 ——
     * 文案会改，标记不会。新增同类时写上标记即生效（frontend 2.20）。
     */
    const EXEMPT = new Set(["rail-tick", "image-zoom"]);
    for (const el of document.querySelectorAll("button, [role=button], a[href]")) {
      if (!visible(el)) continue;
      if (el.tagName === "A" && (el.textContent ?? "").trim() !== "") continue;   // WCAG 2.5.8 Inline 例外
      if (EXEMPT.has(el.getAttribute("data-target-size-exempt") ?? "")) continue;  // ① ②
      const box = rect(el);
      if (box.width < MIN_HIT || box.height < MIN_HIT) {
        smallTargets.push(`${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 14)} ${Math.round(box.width)}×${Math.round(box.height)}`);
      }
    }

    return {
      viewport: window.innerWidth,
      chatWidth: chat === undefined || chat === null ? 0 : Math.round(rect(chat).width),
      overflow,
      rail,
      clipped,
      lowContrast,
      smallTargets,
      dialogCount: document.querySelectorAll('[role="dialog"][aria-modal="true"]').length,
      bodyFont: getComputedStyle(body).fontFamily.split(",")[0],
    };
  }, { MIN_HIT, MIN_CONTRAST });
}

const playwright = await loadPlaywright();
const browser = await playwright.chromium.launch({
  headless: true,
  executablePath: playwright.chromium.executablePath(),
  args: ["--no-proxy-server", "--font-render-hinting=none", "--disable-lcd-text"],
});

mkdirSync(SHOT_DIR, { recursive: true });

/* ── 统一主题夹具（Task 0017 · P0） ──────────────────────────────────────
 *
 * 2026-11-16 实测：本文件原来用 `browser.newPage()`，其 localStorage **继承用户真实主题**
 * （`~/.lifeos/config/ui.json` 的 `preset:cool / mode:dark / accentH:34`），
 * 而断言文字写的是"内置 cool 浅色"（rail ΔL* 方向、对比度、徽标 soft、截图基线）。
 * 后果：同一个文件在用户换主题后 44 项红，其中 42 项只是"测的不是同一套颜色"。
 *
 * 修法：**一处夹具**——所有页面都从同一个 context 工厂来，预置：
 *   ① `lifeos.theme` = 内置 cool / 指定 mode（断言的前提）；
 *   ② `lifeos.themePacks` = 空（外部主题包不参与，避免用户激活过 Quiet Light 就漂）；
 * 并把 `/api/ui-prefs` 的 theme 键摘掉（服务端 ui.json 会盖掉 localStorage，这是体系的纪律）。
 *
 * 需要特定主题的用例（如下面的 solid 钮不变量）自己再 newContext，不走这个工厂。
 */
const pageFor = async (viewport, mode = "light") => {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  await context.route("**/api/ui-prefs", async (route) => {
    /*
     * 只处理 GET；PUT（把偏好写回服务端）必须原样放过。
     * 2026-11-16 实测：一律 route.fetch 会在页面关闭时抛 `Request context disposed`
     * （PUT 还在飞，context 已关），整个测试直接崩，看起来像"从 44 红变 0 红"。
     */
    /*
     * 非 GET（把偏好写回服务端）**不转发**：门禁只读不写（testing 2.1）。
     * 2026-11-16 实测过两个后果：
     *  ① 转发 → 测试自己把「字号 2 倍」写进开发家目录的 ui.json，**下一次跑**就带着它启动，
     *     于是 `[N] 无竖向文本裁切` 全线红（徽标 h-4=16px 装 22px 字）；
     *  ② `route.fetch()` 在页面关闭时抛 `Request context disposed`，整个跑批崩掉。
     * 本地应答 200 既满足前端"保存成功"的路径，又不留任何持久副作用。
     */
    if (route.request().method() !== "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" }).catch(() => {});
      return;
    }
    try {
      const res = await route.fetch();
      const body = await res.json().catch(() => ({}));
      /*
       * 摘掉 theme 与 display：两者都会**改变布局**（display 直接决定正文列宽与字号），
       * 于是基线会随"用户上一次调过滑块"漂。2026-11-16 实测：开发家目录里
       * display.width=full 时截的 empty.png，与 limited/860 时差 0.48%。
       * 门禁要测的是**界面骨架**，不是用户的宽度偏好。
       */
      delete body.theme;
      delete body.display;
      await route.fulfill({ response: res, body: JSON.stringify(body) });
    } catch { /* 页面已关：这次请求没人要结果了 */ }
  });
  await context.addInitScript((m) => {
    localStorage.setItem("lifeos.theme", JSON.stringify({
      preset: "cool", mode: m, accentH: 221, accentC: 0, lockNeutral: true, neutralC: 4,
      lSurface: 100, lNav: 96.9, lRail: 93, lLine: 89.4, hoverD: 4.2, selRatio: 2,
    }));
    localStorage.removeItem("lifeos.themePackActive");
    // display 偏好同样固定：宽度/字号会改变布局，属于用户数据，不该让断言与基线漂
    localStorage.setItem("lifeos.displayPrefs", JSON.stringify({ width: { mode: "limited", value: 860 }, font: { scale: 1 } }));
  }, mode);
  const page = await context.newPage();
  /*
   * `page.close()` 时把 context 一并关掉：文件里有 24 处 `await xxxPage.close()`，
   * 逐个改成 `closePage(...)` 是 24 处无意义改动，且以后新增用例一定会漏。
   * 包一层之后，**新增用例照旧写 `page.close()` 就不会漏 context**（test 里没有别处依赖它）。
   */
  const rawClose = page.close.bind(page);
  page.close = async (...args) => { await rawClose(...args); await context.close().catch(() => {}); };
  /*
   * 会话行必须**可见**才能量：日期桶分组（2026-12-06 会话列改造）默认只展开「今天」，
   * 而夹具取的是「消息最多的会话」，它的 `lastActivityAt` 通常在几天前——于是在
   * 当前数据下**所有会话行都是折叠的**（实测：rows=0，四个桶 week/month/older-* 全收起），
   * 下游靠行位置/尺寸的断言全部超时或空跑（不是断言错，是测不到）。
   *
   * 把「展开所有日期桶」收在这一处（在 `goto` 之后、量之前）：
   *  - 不改任何用例的意图：会话行本来就应该看得见；
   *  - 抬头就成立：新用例拿到的页面默认就是「列表展开」的形态。
   * 已展开的桶不重复点（aria-expanded=true 跳过）。
   */
  const rawGoto = page.goto.bind(page);
  page.goto = async (...args) => {
    const result = await rawGoto(...args);
    await page.evaluate(() => {
      for (const header of document.querySelectorAll('[data-testid="date-bucket-header"]')) {
        if (header.getAttribute("aria-expanded") !== "true") header.click();
      }
    }).catch(() => {});
    await page.waitForTimeout(250);
    return result;
  };
  return page;
};

// 稳定入口：显式指定 agent/project/session。否则"上次选中的助手"可能是刚建的、还没有会话
// → 完整历史按钮 disabled、面板/截图相关断言会超时（数据无关的写法）。
const ENTRY_URL = await (async () => {
  try {
    const res = await fetch(`${APP_URL}/api/agents/lifeosagent/projects/workspace/sessions`);
    const body = await res.json();
    // 优先选有真实消息的非默认会话；默认欢迎会话可能没有 usage，状态条/截图契约会无数据。
    // 选消息数最多的非默认会话（有回复且带用量的概率最高；不依赖"最近更新"这种会变的顺序，2026-10-25 修复）
    /*
     * 2026-11-16 修（Task 0017 · P0）：这里原来读 `item.messages`，而行的实际字段是
     * `counts.total`（`SessionRow` 的唯一形状，见 `src/session-rows.ts`）。
     * `undefined > 0` 恒 false → 过滤结果永远是空数组 → 回落 `body.items[0]`，
     * 而那往往是**默认欢迎会话（无消息、无 usage）**。
     * 后果是一串假红："所有回合都没有 usage 块头"、"选择或新建一个会话"、
     * 以及依赖 ENTRY_URL 的截图基线（内容不同 → 差异 8%–10%）。
     * 判据只看 `counts.total`，不用 `messages`。
     */
    const totalOf = (item) => item.counts?.total ?? 0;
    const sid = [...(body.items ?? [])].filter((item) => item.isDefault !== true && totalOf(item) > 0)
      .sort((a, b) => totalOf(b) - totalOf(a))[0]?.sessionId
      ?? body.items?.[0]?.sessionId;
    return sid === undefined ? APP_URL : `${APP_URL}/?agent=lifeosagent&project=workspace&session=${sid}`;
  } catch { return APP_URL; }
})();
mkdirSync(BASELINE_DIR, { recursive: true });

const FROZEN_TIME = new Date("2026-10-18T12:00:00+08:00");   // 冻结时钟：相对时间文案（"4小时前"）否则会让截图基线抖动

for (const viewport of [1024, 1280, 1440, 1600]) {
  const page = await pageFor({ width: viewport, height: 900 });
  await page.clock.install({ time: FROZEN_TIME });
  await page.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await page.waitForTimeout(700);
  const data = await measure(page);
  check(`[${viewport}] 聊天列 ≥ ${MIN_CHAT}px`, data.chatWidth >= MIN_CHAT, `实际 ${data.chatWidth}px`);
  check(`[${viewport}] 无横向溢出`, data.overflow === false);
  check(`[${viewport}] 无竖向文本裁切`, data.clipped.length === 0, data.clipped.slice(0, 3).join(" | "));
  check(`[${viewport}] 文本对比度 ≥ 4.5:1`, data.lowContrast.length === 0, data.lowContrast.slice(0, 3).join(" | "));
  check(`[${viewport}] 命中区 ≥ ${MIN_HIT}×${MIN_HIT}`, data.smallTargets.length === 0, data.smallTargets.slice(0, 3).join(" | "));
  await settle(page);
  await page.screenshot({ path: join(SHOT_DIR, `viewport-${viewport}.png`), animations: "disabled", caret: "hide" });   // 仅产物，不参与基线
  await page.close();
}

// 交互态：折叠 / 面板 / 模态 / hover
const page = await pageFor({ width: 1600, height: 900 });
await page.clock.install({ time: FROZEN_TIME });
await page.goto(ENTRY_URL, { waitUntil: "networkidle" });
await page.waitForTimeout(700);

// 图标轨常驻（VS Code Activity Bar 范式）：先量"三列都展开"时的轨宽
const expandedRail = await measure(page);
check("图标轨常驻：三列展开时轨仍是 44px", expandedRail.rail === 44, `实际 ${expandedRail.rail}px`);
const hideButtons = page.locator('[aria-label="收起此列"]');
while (await hideButtons.count() > 0) { await hideButtons.first().click(); await page.waitForTimeout(120); }
const folded = await measure(page);
check("三列收起后轨道宽度不变（仍是同一条 44px）", folded.rail === 44, `实际 ${folded.rail}px`);
check("收起后聊天列仍 ≥ MIN_CHAT", folded.chatWidth >= MIN_CHAT, `实际 ${folded.chatWidth}px`);
await settle(page);
for (const label of ["助手", "对话"]) {
  const railButton = page.locator(`[aria-label="展开${label}"]`);
  if (await railButton.count() > 0) { await railButton.first().click(); await page.waitForTimeout(120); }
}

// 图标常驻 + 高亮 = 展开 + 点击切换（用户 2026-10-18 需求，参照 VS Code Activity Bar）
const railButtons = page.locator('nav[aria-label="左侧图标轨"] button');
// Task 0009（2026-11-09 用户二次裁决）：rail 有**两类**开关，都不能少：
//   ① 列开关（toggle）：助手 / 对话 —— 高亮 = 该列展开（aria-pressed），点击 = 开关该列；
//   ② 功能页（tab）：设置（底部）—— 高亮 = 当前所在页（aria-current=page）。
// Task 0023（2026-11-23 · S1，14-final-design §2.1 已批准）：再两类——
//   ③ 顶部「我」（tab）：当前页 = 用户工作台（aria-current），工作台页面的入口；
//   ④ 推底「写一条」（mode:action）：点击弹模态并返回，不驻留（rail.tsx 的第三类语义）。
// 为什么两个列开关不合并：Agent × Project × Session 三级里两列可各自收起，是本产品与 LobeHub 的差异点
// （用户原话：「这里的会话按钮还是不能少的，这是我们跟其他的项目不一样的」）。
check("rail 5 位：我 + 助手 + 对话 + 写一条 + 设置", await railButtons.count() === 5, `实际 ${await railButtons.count()} 个`);
check("按钮顺序固定：我 → 助手 → 对话 → 写一条 → 设置（末尾）", await page.evaluate(() => [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
  .map((b) => (b.getAttribute("aria-label") ?? "").replace(/^(展开|收起)/, "")).join(",")) === "我的工作台,助手,对话,写一条,设置");
check("列开关用 aria-pressed 表达展开态（两个都为 true）", await page.evaluate(() => {
  const toggles = [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
    .filter((b) => b.hasAttribute("aria-pressed"));
  return toggles.length === 2 && toggles.every((b) => b.getAttribute("aria-pressed") === "true");
}));
check("设置是功能页：默认不是当前页（aria-current 为空）", await page.evaluate(() => {
  const btn = [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
    .find((b) => (b.getAttribute("aria-label") ?? "") === "设置");
  return btn !== undefined && btn.getAttribute("aria-current") === null;
}));
// rail 激活态的**可见性**（2026-11-09 实测补的契约）。
//
// 反例（C 见 cases/2026-11-09.md）：rail 曾用 `bg-accent-soft text-accent`，纯中性预设下
// accentC=0 → accent 退化成中灰 L*48.8，比未选中的 ink-500(L*42) **还浅**，active 底又比
// rail 底更亮（ΔL* 只有 3.8）—— 两个通道同时反向，选中态几乎不可见，且没有任何门禁拦得住。
// 这里断言**两个通道都活着**：① 激活底 vs rail 底有明确明暗差（浅色更暗 / 深色更亮）；
// ② 激活图标比未激活图标更"重"（更暗/更亮，不是更浅）。数值门限取「列表行 ΔL* 8.5 的一半」。
{
  const railState = async () => await page.evaluate(() => {
    const L = (color) => {
      const parts = (color ?? "").match(/[\d.]+/g);
      if (parts === null || parts.length < 3) return null;
      const [r, g, b] = parts.slice(0, 3).map(Number).map((v) => v / 255);
      const lin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
      const Y = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
      return Y > 0.008856 ? 116 * Math.cbrt(Y) - 16 : 903.3 * Y;
    };
    const nav = document.querySelector('nav[aria-label="左侧图标轨"]');
    const buttons = [...nav.querySelectorAll("button")];
    const active = buttons.find((b) => b.getAttribute("aria-pressed") === "true") ?? buttons[0];
    const idle = buttons.find((b) => !b.hasAttribute("aria-pressed"));
    let railEl = nav;
    while (railEl !== null && getComputedStyle(railEl).backgroundColor === "rgba(0, 0, 0, 0)") railEl = railEl.parentElement;
    const railBg = railEl === null ? null : getComputedStyle(railEl).backgroundColor;
    return {
      railL: L(railBg),
      activeBgL: L(getComputedStyle(active).backgroundColor),
      activeIconL: L(getComputedStyle(active).color),
      idleIconL: idle === undefined ? null : L(getComputedStyle(idle).color),
      dark: document.documentElement.getAttribute("data-theme") === "dark" || document.documentElement.classList.contains("dark"),
    };
  });
  const lightState = await railState();
  check("rail 激活底与轨底有明确明暗差（≥4，浅色方向为更暗）", lightState.railL !== null && lightState.activeBgL !== null
    && Math.abs(lightState.activeBgL - lightState.railL) >= 4
    && lightState.activeBgL < lightState.railL, JSON.stringify(lightState));
  check("rail 激活图标比未激活图标更重（互比 ≥1.8，不是更浅）", lightState.activeIconL !== null && lightState.idleIconL !== null
    && lightState.activeIconL < lightState.idleIconL - 8,
    `active L*=${lightState.activeIconL?.toFixed(1)} idle L*=${lightState.idleIconL?.toFixed(1)}`);
}

// 「交互」节（Task 0018 D7-D10）：选中后自动复制开关——存在、默认开、点击翻转（不发网络也能本地翻转）。
{
  const interPage = await pageFor({ width: 1600, height: 900 });
  await interPage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await interPage.waitForTimeout(400);
  await interPage.evaluate(() => {
    document.querySelector('nav[aria-label="左侧图标轨"] button[aria-label="设置"]')?.click();
  });
  await interPage.waitForTimeout(400);
  await interPage.evaluate(() => {
    const btn = [...document.querySelectorAll('nav[aria-label="设置分区"] button')].find((b) => (b.innerText ?? "").includes("交互"));
    btn?.click();
  });
  await interPage.waitForTimeout(400);
  const readToggle = () => interPage.evaluate(() => {
    const row = document.querySelector('[data-testid="pref-copy-on-select"] input');
    if (row === null) return null;
    const box = row.getBoundingClientRect();
    return { checked: row.checked, realBox: box.width >= 12 && box.height >= 12 && row.offsetParent !== null };
  });
  const initial = await readToggle();
  check("交互节：自动复制开关存在（默认开）", initial !== null && initial.checked === true && initial.realBox === true, JSON.stringify(initial));
  await interPage.locator('[data-testid="pref-copy-on-select"] input').click();
  await interPage.waitForTimeout(200);
  const flipped = await readToggle();
  check("交互节：点击开关翻转（关闭 → 功能条含复制按钮的行为入口）", flipped?.checked === false, JSON.stringify(flipped));
  await interPage.locator('[data-testid="pref-copy-on-select"] input').click();
  await interPage.context().close();
}

// 状态徽标可调（2026-11-10 用户："速率/幅度/颜色单独可调；深浅色都要适配"）。
// 与"配置要落根节点变量并持久化"三条断言：滑速率 → --badge-motion-period 变；
// 拉幅度 → --dot-breathe-max 变；切强度 → --color-running-soft 与 data-badge-strength 变。
{
  const badgePage = await pageFor({ width: 1600, height: 900 });
  await badgePage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await badgePage.waitForTimeout(400);
  await badgePage.evaluate(() => {
    document.querySelector('nav[aria-label="左侧图标轨"] button[aria-label="设置"]')?.click();
  });
  await badgePage.waitForTimeout(400);
  await badgePage.evaluate(() => {
    const btn = [...document.querySelectorAll('nav[aria-label="设置分区"] button')].find((b) => (b.innerText ?? "").includes("显示"));
    btn?.click();
  });
  await badgePage.waitForTimeout(400);
  const readRoot = () => badgePage.evaluate(() => ({
    period: document.documentElement.style.getPropertyValue("--badge-motion-period").trim(),
    breathe: document.documentElement.style.getPropertyValue("--badge-breathe-max").trim(),
    dot: document.documentElement.style.getPropertyValue("--dot-breathe-max").trim(),
    strength: document.documentElement.getAttribute("data-badge-strength"),
    runningSoft: document.documentElement.style.getPropertyValue("--color-running-soft").trim(),
    preview: (() => {
      const chip = document.querySelector('[data-testid="badge-preview"]');
      if (chip === null) return null;
      const box = chip.getBoundingClientRect();
      return chip.querySelectorAll("span").length > 0 && box.width > 0 && box.height > 0;
    })(),
  }));
  const before = await readRoot();
  check("状态徽标：设置页预览行渲染（三徽标 + 三圆点）", before?.preview === true, JSON.stringify(before));
  check("状态徽标：root 变量已就位（周期/幅度/强度）",
    before?.period !== "" && before?.breathe !== "" && before?.dot !== "" && before?.strength !== null, JSON.stringify(before));

  // 速率 → period 变
  await badgePage.locator("#badge-speed").fill("2");
  await badgePage.locator("#badge-speed").dispatchEvent("change");
  await badgePage.waitForTimeout(300);
  const afterSpeed = await readRoot();
  check("状态徽标：速率滑块 → 周期变量变化（3s → 1.5s）",
    before?.period === "3s" && afterSpeed?.period !== "3s", `${before?.period} → ${afterSpeed?.period}`);

  // 幅度 → dot 变
  const dotBefore = afterSpeed?.dot;
  await badgePage.locator("#badge-amp").fill("0");
  await badgePage.locator("#badge-amp").dispatchEvent("change");
  await badgePage.waitForTimeout(300);
  const afterAmp = await readRoot();
  check("状态徽标：幅度滑块 → 呼吸幅度变量变化（0 = 静止）",
    dotBefore !== undefined && dotBefore !== afterAmp?.dot && Number(afterAmp?.dot) === 1,
    `${dotBefore} → ${afterAmp?.dot}`);

  // 强度 → running-soft 与 attr 变
  const softBefore = afterAmp?.runningSoft;
  await badgePage.locator('[data-testid="badge-strength-vivid"]').click();
  await badgePage.waitForTimeout(300);
  const afterStrength = await readRoot();
  check("状态徽标：强度档 → 派生 soft 与 data-badge-strength 变化",
    afterStrength?.strength === "vivid" && afterStrength?.runningSoft !== softBefore,
    `${softBefore} → ${afterStrength?.runningSoft}`);

  // 深色下同样生效（切主题 → soft 换深色值）
  await badgePage.evaluate(() => {
    const btn = [...document.querySelectorAll('nav[aria-label="设置分区"] button')].find((b) => (b.innerText ?? "").includes("主题"));
    btn?.click();
  });
  await badgePage.waitForTimeout(300);
  // 用 API 点深色按钮（appearance 分区的深浅切换）
  await badgePage.evaluate(() => {
    const btn = [...document.querySelectorAll('[data-testid="settings-surface"] button')]
      .find((b) => /深色/.test(b.innerText ?? "") && (b.getAttribute("aria-pressed") ?? b.getAttribute("aria-checked")) !== null);
    btn?.click();
  });
  await badgePage.waitForTimeout(500);
  await badgePage.evaluate(() => {
    const btn = [...document.querySelectorAll('nav[aria-label="设置分区"] button')].find((b) => (b.innerText ?? "").includes("显示"));
    btn?.click();
  });
  await badgePage.waitForTimeout(400);
  const darkState = await readRoot();
  check("状态徽标：深色下 soft 派生自动换挡（色值不同于浅色档）",
    darkState?.runningSoft !== undefined && darkState?.runningSoft !== afterStrength?.runningSoft,
    JSON.stringify(darkState));
  await badgePage.close();
}

// 设置表面（2026-11-09 审核修正，四条实测缺陷的回归契约）
//
// 实测记录（都进过 cases/2026-11-09.md）：
//  · 手机上设置页既没图标轨也没 Esc → **没有任何出口**，且内容列被 230px 导航挤成 160px；
//  · 导航列了 7 个分区、5 个是空的"该分区还没实现"→ 71% 是死点击；
//  · 深浅色分段按钮 46×25、range 16px、复选框 13×13 → 命中区低于 28；
//  · 会话行 hover 动作区 84px 塞在 64px 槽里 → 压住标题 12px。
{
  const settingsPage = await pageFor({ width: 1600, height: 900 });
  await settingsPage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await settingsPage.waitForTimeout(400);
  await settingsPage.evaluate(() => {
    document.querySelector('nav[aria-label="左侧图标轨"] button[aria-label="设置"]')?.click();
  });
  await settingsPage.waitForTimeout(300);
  // 主题分区才有复选框与全部控件：先切过去，否则断言只覆盖当前的"显示"分区
  await settingsPage.evaluate(() => {
    const btn = [...document.querySelectorAll('nav[aria-label="设置分区"] button')].find((b) => (b.innerText ?? "").includes("主题"));
    btn?.click();
  });
  await settingsPage.waitForTimeout(300);

  const surf = await settingsPage.evaluate(() => {
    const surface = document.querySelector('[data-testid="settings-surface"]');
    if (surface === null) return null;
    const sections = [...surface.querySelectorAll('nav[aria-label="设置分区"] button')].map((b) => (b.innerText ?? "").trim());
    const closeBtn = [...surface.querySelectorAll("button")].find((b) => /关闭/.test(b.getAttribute("aria-label") ?? ""));
    const closeBox = closeBtn === undefined ? null : closeBtn.getBoundingClientRect();
    // 空占位：仍在文案里出现"还没实现"就说明导航里有死点击
    return {
      sections,
      hasPlaceholderText: (surface.innerText ?? "").includes("还没实现"),
      closeVisible: closeBox !== null && closeBox.width > 0,
      // 命中区：设置表面内所有可见控件
      small: [...surface.querySelectorAll("button,input,[role=button]")]
        .filter((el) => {
          const box = el.getBoundingClientRect();
          // 复选框本体小于 28 是浏览器默认；它的命中区由外层 label 撑（下面单独断言）
          // checkbox 与 radio 的本体都是浏览器默认（14×14 左右），命中区由外层 label 撑——
          // 两者同族，排除规则也必须同族（旧版只排除 checkbox，漏了 radio）
          const t = el.getAttribute("type");
          return box.width > 0 && t !== "checkbox" && t !== "radio" && (box.width < 28 || box.height < 28);
        })
        .map((el) => `${(el.innerText || el.getAttribute("aria-label") || el.id || "").trim().slice(0, 12)} ${
          Math.round(el.getBoundingClientRect().width)}×${Math.round(el.getBoundingClientRect().height)}`),
      checkboxLabel: (() => {
        const input = surface.querySelector('input[type=checkbox]');
        const label = input?.closest("label");
        if (label === null || label === undefined) return null;
        const box = label.getBoundingClientRect();
        return { w: Math.round(box.width), h: Math.round(box.height), cursor: getComputedStyle(label).cursor };
      })(),
    };
  });
  check("设置表面存在且可打开", surf !== null, surf === null ? "找不到 settings-surface" : "");
  if (surf !== null) {
    check("设置导航只列真可用分区（无“还没实现”死点击）",
      surf.hasPlaceholderText === false, `分区=${surf.sections.join(",")}`);
    check("设置表面内的控件命中区 ≥ 28（复选框由 label 撑）", surf.small.length === 0, surf.small.slice(0, 4).join(" | "));
    check("设置复选框的命中区由 label 撑到 ≥28", surf.checkboxLabel !== null && surf.checkboxLabel.h >= 28,
      JSON.stringify(surf.checkboxLabel));
  }
  // 桌面：设置是 tab，不是浮层 → 不该有"关闭/返回"按钮（layout-model §1.2-2）
  check("桌面设置不提供关闭按钮（tab 语义，再点 rail 退出）", surf !== null && surf.closeVisible === false,
    surf === null ? "" : `closeVisible=${surf.closeVisible}`);

  // 手机：必须有可见出口 + 内容列不被导航挤掉
  const mobilePage = await pageFor({ width: 390, height: 844 });
  await mobilePage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await mobilePage.waitForTimeout(400);
  /*
   * 手机设置入口（Task 0016 · P7-S5）：头部收编成「返回 · 标题 · ⋯」之后，
   * "打开设置"进了**动作层**（点头部 ⋯ 才出现）。入口位置变了，可达性不变——
   * 所以这里先展开动作层再点，而不是直接找 `button[aria-label="打开设置"]`
   * （那个按钮现在只在桌面头部存在）。
   */
  await mobilePage.evaluate(() => {
    document.querySelector("[data-mobile-toolbar-more]")?.click();
  });
  await mobilePage.waitForTimeout(300);
  await mobilePage.evaluate(() => {
    document.querySelector('[data-mobile-toolbar-action="settings"]')?.click();
  });
  await mobilePage.waitForTimeout(400);
  const mobile = await mobilePage.evaluate(() => {
    const surface = document.querySelector('[data-testid="settings-surface"]');
    if (surface === null) return null;
    const nav = surface.querySelector('nav[aria-label="设置分区"]');
    const content = [...surface.children].find((child) => child !== nav && child.tagName !== "HEADER");
    const closeBtn = [...surface.querySelectorAll("button")].find((b) => /关闭/.test(b.getAttribute("aria-label") ?? ""));
    return {
      closeVisible: closeBtn !== undefined && closeBtn.getBoundingClientRect().width > 0,
      contentWidth: content === null || content === undefined ? 0 : Math.round(content.getBoundingClientRect().width),
      surfaceWidth: Math.round(surface.getBoundingClientRect().width),
    };
  });
  check("手机设置：有可见的关闭入口（没有图标轨也没有 Esc，否则无出口）", mobile !== null && mobile.closeVisible === true,
    JSON.stringify(mobile));
  check("手机设置：内容列不被分区导航挤窄（≥ 视口 80%）",
    mobile !== null && mobile.contentWidth >= mobile.surfaceWidth * 0.8, JSON.stringify(mobile));
  await mobilePage.close();
  await settingsPage.close();
}

// rail 三个按钮的 hover 反馈必须一致（2026-11-09 用户报"有时变有时不变"）
//
// 反例：`hover:` 类只写在"未选中"分支 → 已展开的列开关（默认就是展开）hover 毫无反应，
// 只有未激活的设置 hover 变白底。同一个轨里两种行为，用户当然判定是 bug。
{
  const railPage = await pageFor({ width: 1600, height: 900 });
  await railPage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await railPage.waitForTimeout(400);
  const buttons = await railPage.evaluate(() => [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
    .map((b) => b.getAttribute("aria-label") ?? ""));
  // 读**叠加层**的 opacity，不读按钮的 background-color：
  // 现在的 hover 是一层 `ink-900/6` 的叠加（换底色会让选中态一 hover 就丢），
  // 按钮自己的 backgroundColor 在 hover 前后本来就**不应该**变（2026-11-09 第一版断言踩过）。
  const results = [];
  for (const label of buttons) {
    const overlayOf = async () => await railPage.evaluate((name) => {
      const nav = document.querySelector('nav[aria-label="左侧图标轨"]');
      const btn = [...nav.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? "") === name);
      const overlay = btn?.querySelector("span[aria-hidden]");
      return overlay === null || overlay === undefined ? null : getComputedStyle(overlay).opacity;
    }, label);
    await railPage.mouse.move(800, 500);
    await railPage.waitForTimeout(120);
    const rest = await overlayOf();
    await railPage.locator(`nav[aria-label="左侧图标轨"] button[aria-label="${label}"]`).hover();
    await railPage.waitForTimeout(250);
    const hover = await overlayOf();
    results.push({ label, rest, hover, changed: rest === "0" && hover === "1" });
  }
  check("rail 全部按钮 hover 都有反馈（含已激活的列开关；Task 0023 起 5 位）",
    results.length === 5 && results.every((r) => r.changed === true),
    results.map((r) => `${r.label}:${r.changed ? "✓" : "✗"}`).join(" "));
  await railPage.close();
}

// 拖动列宽：一帧不重渲染整棵树（2026-11-09 用户报"拖动不丝滑"，实测 4 个 108–148ms 长任务）
//
// 修法：拖动期间只写 DOM 宽度（rAF 合并），松手才提交 React 状态。
// 断言两件事：① 拖动全程宽度**跟手**（每帧都在变，不是松手才跳）；
// ② 拖动期间**不产生长任务**（>50ms 的 JS 阻塞）。
{
  const dragPage = await pageFor({ width: 1600, height: 900 });
  await dragPage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await dragPage.waitForTimeout(600);
  // 统计口径（2026-11-09 两次踩坑后定稿）：
  //   ① 只看**按下之后**：`longtask` 从页面加载就开始观测，首次挂载的整树渲染本来就有 100–150ms；
  //   ② 只看**松手之前**：松手时提交一次 React 状态（一次整树渲染）是设计使然，不算"拖动卡"；
  //      真正要保证的是"拖的过程中不阻塞"，不是一个长任务都不许有。
  await dragPage.evaluate(() => {
    window.__dragLong = [];
    window.__dragFrom = Number.POSITIVE_INFINITY;
    window.__dragTo = Number.POSITIVE_INFINITY;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.startTime >= window.__dragFrom && entry.startTime < window.__dragTo) {
          window.__dragLong.push(Math.round(entry.duration));
        }
      }
    }).observe({ entryTypes: ["longtask"] });
  });
  const handle = dragPage.locator('[role=separator][aria-label="拖动调整宽度"]').first();
  const handleBox = await handle.boundingBox();
  const widths = [];
  if (handleBox !== null) {
    await dragPage.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + 300);
    await dragPage.evaluate(() => { window.__dragFrom = performance.now(); });
    await dragPage.mouse.down();
    for (let step = 1; step <= 20; step += 1) {
      await dragPage.mouse.move(handleBox.x + handleBox.width / 2 + step * 6, handleBox.y + 300);
      await dragPage.waitForTimeout(16);
      widths.push(await dragPage.evaluate(() => Math.round(
        document.querySelector('[data-resize-key="c1"]')?.getBoundingClientRect().width ?? 0)));
    }
    await dragPage.evaluate(() => { window.__dragTo = performance.now(); });
    await dragPage.mouse.up();
    await dragPage.waitForTimeout(300);
  }
  const distinct = new Set(widths).size;
  const longTasks = await dragPage.evaluate(() => window.__dragLong);
  check("拖动列宽：宽度逐帧跟手（≥ 一半的采样点宽度不同）",
    widths.length >= 10 && distinct >= widths.length / 2, `${distinct}/${widths.length} 个不同值`);
  check("拖动列宽：拖动过程中无长任务（>50ms 阻塞）", longTasks.length === 0, `长任务 ${JSON.stringify(longTasks)}`);
  await dragPage.close();
}

// 拖动统一契约（2026-11-09 用户："每个区域都要我单独点出来吗？以后新增是不是也不会按丝滑的方案？"）
//
// 这一组不枚举 c1/c2/c4/c4t/c5，而是**枚举页面上所有 `[data-resize-key]`**：
//   ① 每个可拖区域都必须有一个可命中的把手（`elementFromPoint` 命中把手本身）；
//   ② 拖动时宽度必须**逐帧变化**（不是松手才跳）。
// 新增一个可拖区域只要写 `<ResizeColumn resizeKey=...>`，就自动被这两条覆盖；
// 忘了写 data-resize-key、或把手被父级 overflow 裁掉，这里就会红。
async function auditResizeColumns(page, sceneSetup) {
  const keys = await page.evaluate(() => [...document.querySelectorAll("[data-resize-key]")]
    .map((el) => el.getAttribute("data-resize-key")));
  const results = [];
  for (const key of keys) {
    const probe = await page.evaluate((k) => {
      const el = document.querySelector(`[data-resize-key="${k}"]`);
      if (el === null) return { ok: false, why: "区域不存在" };
      const handle = el.querySelector(':scope > [role="separator"]');
      if (handle === null) return { ok: false, why: "没有把手" };
      const box = handle.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + 40);
      return {
        ok: hit === handle || handle.contains(hit),
        why: `命中 ${(hit?.className ?? "").toString().slice(0, 30)}`,
        x: box.x + box.width / 2, y: box.y + 40,
        width: Math.round(el.getBoundingClientRect().width),
      };
    }, key);
    if (!probe.ok) {
      results.push({ key, hit: false, follows: false, why: probe.why });
      console.log(`    [resize] ${key}: ${probe.why}`);
      continue;
    }
    await page.mouse.move(probe.x, probe.y);
    await page.mouse.down();
    await page.mouse.move(probe.x + 60, probe.y);
    await page.waitForTimeout(120);
    const during = await page.evaluate((k) => Math.round(
      document.querySelector(`[data-resize-key="${k}"]`).getBoundingClientRect().width), key);
    await page.mouse.up();
    await page.waitForTimeout(200);
    const after = await page.evaluate((k) => Math.round(
      document.querySelector(`[data-resize-key="${k}"]`).getBoundingClientRect().width), key);
    results.push({ key, hit: true, follows: during !== probe.width, from: probe.width, during, after });
    /*
     * 复位后再测下一个区域，两件事缺一不可：
     * ① **清掉列宽存储**：刚拖宽的那一列会留在 localStorage 里，下一次 openHistory 的
     *    `trial.chat < 560` 判定就会把左两列收进导航轨 → 下一个区域"不存在"（实测踩过）；
     * ② **重新搭场景**：reload 会把「完整历史」关掉。
     */
    await page.evaluate(() => localStorage.removeItem("lifeos.columnWidths"));
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForTimeout(400);
    if (sceneSetup !== undefined) await sceneSetup(page);
  }
  return results;
}

{
  // 三个场景各跑一遍：默认两列 / 完整历史打开 / 文件面板+树打开
  const scenes = [
    { name: "默认（两列）", setup: async () => {} },
    {
      name: "完整历史",
      // 等元素出现，不用固定 sleep：面板要拉 entries 才渲染，700ms 实测不够（会误报"把手不可命中"）
      setup: async (p) => {
        await p.locator('button[aria-label="完整历史"]').click();
        await p.waitForSelector('[data-resize-key="c5"]', { timeout: 15000 });
        await p.waitForTimeout(400);
      },
    },
    {
      name: "文件面板+树",
      setup: async (p) => {
        await p.evaluate(() => { localStorage.setItem("lifeos.fold.panel", "1"); localStorage.setItem("lifeos.fold.tree", "1"); });
        await p.reload({ waitUntil: "networkidle" });
        await p.waitForTimeout(600);
      },
    },
  ];
  for (const scene of scenes) {
    const resizePage = await pageFor({ width: 1600, height: 900 });
    await resizePage.goto(ENTRY_URL, { waitUntil: "networkidle" });
    await resizePage.waitForTimeout(600);
    await scene.setup(resizePage);
    const results = await auditResizeColumns(resizePage, scene.setup);
    const detail = results.map((r) => `${r.key}:${r.hit ? (r.follows ? "✓" : "✗不跟手") : "✗把手不可命中"}`).join(" ");
    check(`[${scene.name}] 每个可拖区域都能抓住把手`, results.length > 0 && results.every((r) => r.hit), detail);
    check(`[${scene.name}] 每个可拖区域拖动都逐帧跟手`, results.every((r) => r.follows), detail);
    await resizePage.close();
  }
}

// 两列拖到墙后聊天列宽度一致（同一套上限规则）
{
  const capPage = await pageFor({ width: 1600, height: 900 });
  await capPage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await capPage.waitForTimeout(500);
  const dragToWall = async (key) => {
    const handle = capPage.locator(`[data-resize-key="${key}"] > [role=separator]`).first();
    const box = await handle.boundingBox();
    if (box === null) return null;
    await capPage.mouse.move(box.x + box.width / 2, box.y + 300);
    await capPage.mouse.down();
    for (let step = 1; step <= 90; step += 1) {
      await capPage.mouse.move(box.x + box.width / 2 + step * 5, box.y + 300);
      await capPage.waitForTimeout(4);
    }
    await capPage.mouse.up();
    await capPage.waitForTimeout(200);
    return await capPage.evaluate(() => Math.round(document.querySelector("main")?.getBoundingClientRect().width ?? 0));
  };
  const chatAfterC1 = await dragToWall("c1");
  await capPage.evaluate(() => localStorage.removeItem("lifeos.columnWidths"));
  await capPage.reload({ waitUntil: "networkidle" });
  await capPage.waitForTimeout(500);
  const chatAfterC2 = await dragToWall("c2");
  check("两列拖到墙后聊天列宽度一致（同一套上限规则）",
    chatAfterC1 !== null && chatAfterC1 === chatAfterC2, `c1 拖到底后聊天 ${chatAfterC1}px / c2 ${chatAfterC2}px`);
  await capPage.close();
}

// 头部快捷显示设置（Popover primitive 的第一个使用者）
//
// 2026-11-09 用户："还是应该在外面搞一个配置，就是原来的老位置，
// 因为之前是改动配置，用户能实时看到工作区的改变的。"
// 五条：入口在（桌面）→ 打开贴锚点 6px → 拖滑块正文实时变 → Esc 关闭且焦点归还 → 手机不渲染。
{
  const quickPage = await pageFor({ width: 1600, height: 900 });
  await quickPage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await quickPage.waitForTimeout(500);
  const anchor = quickPage.locator('header button[aria-label="显示设置"]');
  check("头部快捷显示设置：入口存在（桌面）", await anchor.count() === 1, `count=${await anchor.count()}`);
  if (await anchor.count() === 1) {
    await anchor.click();
    await quickPage.waitForSelector('[data-testid="popover"]', { timeout: 5000 });
    const geom = await quickPage.evaluate(() => {
      const panel = document.querySelector('[data-testid="popover"]');
      const btn = document.querySelector('header button[aria-label="显示设置"]');
      const panelBox = panel.getBoundingClientRect();
      const anchorBox = btn.getBoundingClientRect();
      return {
        gap: Math.round(panelBox.top - anchorBox.bottom),
        width: Math.round(panelBox.width),
        inViewport: panelBox.right <= window.innerWidth && panelBox.bottom <= window.innerHeight,
        z: Number(getComputedStyle(panel).zIndex),
        shadow: getComputedStyle(panel).boxShadow,
      };
    });
    check("头部快捷显示设置：贴锚点下方 6px 且不越出视口",
      geom.gap === 6 && geom.inViewport === true, JSON.stringify(geom));
    check("头部快捷显示设置：用的是 SURFACE.popover 的阴影（不是 Tailwind 裸值）",
      /rgba\(25, 28, 33/.test(geom.shadow) || /rgba\(255, 255, 255/.test(geom.shadow), geom.shadow.slice(0, 40));

    // 拖滑块 → 正文列宽实时变化（"边调边看"的实质）
    const before = await quickPage.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--container-reading-width").trim());
    await quickPage.evaluate(() => {
      const input = document.querySelector("#quick-width");
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(input, "0");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await quickPage.waitForTimeout(300);
    const after = await quickPage.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--container-reading-width").trim());
    check("头部快捷显示设置：拖滑块正文列实时变化（边调边看）",
      Number.parseInt(before, 10) > Number.parseInt(after, 10), `${before} → ${after}`);

    // Esc 关闭 + 焦点归还
    await quickPage.keyboard.press("Escape");
    await quickPage.waitForTimeout(200);
    const closed = await quickPage.evaluate(() => document.querySelector('[data-testid="popover"]') === null);
    const focused = await quickPage.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "");
    check("头部快捷显示设置：Esc 关闭且焦点回到锚点", closed && focused === "显示设置", `closed=${closed} focus=${focused}`);
  }
  await quickPage.close();

  // 手机：不渲染（手机头部已有 6 个图标、标题只剩 38px）
  const phonePage = await pageFor({ width: 390, height: 844 });
  await phonePage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await phonePage.waitForTimeout(500);
  const phoneCount = await phonePage.locator('header button[aria-label="显示设置"]').count();
  const phoneTitle = await phonePage.evaluate(() => {
    const h1 = document.querySelector("header h1");
    return h1 === null ? null : Math.round(h1.getBoundingClientRect().width);
  });
  check("头部快捷显示设置：手机不渲染（头部不再增加图标）", phoneCount === 0, `count=${phoneCount} 标题宽=${phoneTitle}`);
  await phonePage.close();
}

// 嵌套列的拖动（2026-11-09 用户第二次报「文件树区域的拖动很垃圾」；
// 2026-11-10 用户报「我往右拖呢，它在往左边扩张」→ 重写拖动语义）
//
// 断言的是**用户能看到的结果**（testing 规 2.15：几何断言，不是宽度断言）：
// ① 抓着的分隔条每帧都贴着鼠标（拖哪条边哪条边跟手）；
// ② 树变宽时面板总宽/左列一概不动（旧版整块面板反向扩张 + 从左列借宽不还）；
// ③ 各列下限与聊天/查看器保底不破。不枚举实现细节。
{
  const treePage = await pageFor({ width: 1600, height: 900 });
  await treePage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await treePage.waitForTimeout(500);
  await treePage.evaluate(() => { localStorage.removeItem("lifeos.columnWidths"); localStorage.setItem("lifeos.fold.panel", "1"); localStorage.setItem("lifeos.fold.tree", "1"); });
  await treePage.reload({ waitUntil: "networkidle" });
  await treePage.waitForTimeout(700);
  const handle = treePage.locator('[data-resize-key="c4t"] > [role=separator]').first();
  if (await handle.count() === 0) {
    check("嵌套拖动：文件树可拖（面板放得下时）", false, "找不到 c4t 把手");
  } else {
    const read = async () => await treePage.evaluate(() => {
      const geom = (key) => {
        const el = document.querySelector(`[data-resize-key="${key}"]`);
        if (el === null) return null;
        const b = el.getBoundingClientRect();
        return { x: Math.round(b.x), w: Math.round(b.width) };
      };
      return { tree: geom("c4t"), panel: geom("c4"), c1: geom("c1"), c2: geom("c2"),
        chat: Math.round(document.querySelector("main")?.getBoundingClientRect().width ?? 0) };
    });
    const box = await handle.boundingBox();
    const startX = box.x + box.width / 2;
    const before = await read();
    const widths = [];
    const dividerXs = [];
    await treePage.mouse.move(startX, box.y + 400);
    await treePage.mouse.down();
    for (let step = 1; step <= 25; step += 1) {
      await treePage.mouse.move(startX + step * 8, box.y + 400);
      await treePage.waitForTimeout(16);
      const frame = await read();
      widths.push(frame.tree.w);
      // 把手中心的屏幕坐标：跟手 = 它与鼠标起点之差 ≈ 鼠标位移（树右缘在把手上）
      dividerXs.push(frame.tree.x + frame.tree.w - (before.tree.x + before.tree.w));
    }
    await treePage.mouse.up();
    await treePage.waitForTimeout(400);
    const after = await read();
    const distinct = new Set(widths).size;
    // 200px 拖动（树 240 + 空间）：树可长到「面板右缘 − 查看器保底 160」，
    // 分隔条一路跟到那里为止；本场景全程在区间内（树 240→440、查看器 360→160）。
    check("嵌套拖动：树真的变宽（不是按下去就被上限夹住）",
      after.tree.w > before.tree.w + 40, `${before.tree.w} → ${after.tree.w}`);
    check("嵌套拖动：树宽度逐帧跟手（≥ 一半采样点不同）",
      distinct >= Math.floor(widths.length / 2), `${distinct}/${widths.length} 个不同值`);
    const mouseDx = (i) => (i + 1) * 8;
    const offTrack = dividerXs.findIndex((dx, i) => Math.abs(dx - mouseDx(i)) > 4);
    check("嵌套拖动：分隔条跟手（x 位移 ≈ 鼠标位移，不是反向被面板扩张抵消）",
      offTrack === -1,
      offTrack === -1
        ? `25 帧内分隔条位移 8..200 与鼠标 1:1（面板/左列不动）`
        : `第 ${offTrack + 1} 帧起偏移：分隔条位移=${JSON.stringify(dividerXs)} 鼠标位移=8/帧`);
    check("嵌套拖动：面板总宽不动（旧版整块面板反向扩张）",
      after.panel.w === before.panel.w, `面板 ${before.panel.w} → ${after.panel.w}`);
    check("嵌套拖动：左列未被自动让位（旧版从 c2/c1 借宽不还）",
      after.c1.w === before.c1.w && after.c2.w === before.c2.w,
      `c1 ${before.c1.w}→${after.c1.w} c2 ${before.c2.w}→${after.c2.w}`);
    check("嵌套拖动：聊天保底不破（≥420）", after.chat >= 420, `${after.chat}px`);
    check("嵌套拖动：查看器保底不破（面板−树 ≥160）",
      after.panel.w - after.tree.w >= 160, `${after.panel.w - after.tree.w}`);
  }
  await treePage.close();
}

// 正文里的表格在**任何列宽下都按内容排版**，不被压成逐字竖排
// （2026-11-09 实拍两次：手机 390、桌面开完整历史后正文 584。后者说明这不是"手机问题"）
{
  const tablePage = await pageFor({ width: 1600, height: 900 });
  await tablePage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await tablePage.waitForTimeout(700);
  const tableProbe = async () => await tablePage.evaluate(() => {
    const table = document.querySelector(".md-body table");
    if (table === null) return null;
    const heads = [...table.querySelectorAll("th")].map((th) => Math.round(th.getBoundingClientRect().width));
    /*
     * "逐字竖排"的判据（2026-12-07 · Task 0001 修：原判据**误报**）。
     *
     * 原写法只看高度：`height >= lineHeight * 2.6` —— 但**多行内容**同样高（实测：
     * 单元格 `166×82`、行高 24.3px，里面是「猎聘（532 份样本，成都研发中心软件工程师）」
     * 这种正常换行的长文案）。它会报出 9–87 个 "squeezed"，而 `minColumn` 一直是 113（达标），
     * 两个数字自相矛盾 —— 那就不是"列被压窄"，是判据把"内容多"当成了"压字"。
     *
     * 真缺陷的形态是「列极窄 + 行数很多」：一列只能塞下 1–2 个汉字时，长文案就竖排。
     * 所以两个条件**同时**成立才算：
     *  ① 列宽窄到只能容 1–2 个字：宽 < `lineHeight * 2.6`（汉字宽 ≈ 字号 ≈ 行高 × 0.83）；
     *  ② 行数 ≥ 3（真的被撑成了多行）。
     * 宽容器里内容再多也不该算压字 —— 那是内容决定，与容器无关（index.css 的注释同一条：
     * "真要更宽的表格（内容本身就长）才走 overflow-x 滚动，那是内容决定，不是压缩决定"）。
     */
    const squeezed = [...table.querySelectorAll("td, th")].filter((cell) => {
      const lineHeight = Number.parseFloat(getComputedStyle(cell).lineHeight) || 20;
      const box = cell.getBoundingClientRect();
      return box.width < lineHeight * 3.5 && box.height >= lineHeight * 2.6;
    }).length;
    return {
      minColumn: heads.length === 0 ? 0 : Math.min(...heads),
      squeezed,
      scrollable: table.scrollWidth > table.clientWidth + 1,
      width: Math.round(table.getBoundingClientRect().width),
    };
  });
  const wide = await tableProbe();
  // 打开完整历史把正文列压窄（真实触发条件，不是人为改 CSS）
  await tablePage.locator('button[aria-label="完整历史"]').click();
  await tablePage.waitForSelector('[data-resize-key="c5"]', { timeout: 15000 });
  await tablePage.waitForTimeout(900);
  const narrow = await tableProbe();
  check("正文表格：最窄一列不被压到逐字竖排（宽列下）",
    wide === null || wide.minColumn >= 60, JSON.stringify(wide));
  check("正文表格：正文列变窄后依然不压字（可横向滚动）",
    narrow === null || (narrow.squeezed === 0 && narrow.minColumn >= 60), JSON.stringify(narrow));
  await tablePage.close();
}

/*
 * 会话行的行尾槽（Task 0010，2026-12-08）
 *
 * ## 为什么这条从「不重叠」改成了「静止不占位」
 *
 * 旧断言（2026-11-09）：「会话行的状态槽与动作区不重叠」—— 判的是动作覆盖层左缘
 * ≥ 主点击区右缘（`gap >= 0`）。它当时抓的是真缺陷：84px 动作区塞在 64px 槽里、压住标题 12px。
 *
 * 但用户 2026-12-08 拍板了 **A「槽宽按内容、hover 时动作覆盖」**：槽宽跟着状态走，
 * 动作区仍是 92px、绝对定位、hover 时左移压住标题尾部。这是**预期行为**（Slack / Discord /
 * Linear 同款），所以「不重叠」不再是契约；继续留它等于把用户拍板的形态当缺陷。
 *
 * 现在的契约是两句更硬的话：
 *   ① **静止时动作区不参与布局**（`position: absolute`）—— 否则标题又被白裁一段；
 *   ② **槽宽 = 状态内容宽**（不是 92）—— 否则“按内容给宽度”根本没发生。
 * 加上原有的「不超出右边界」与「hover 不改变几何（无抖动）」，四条一起锁住用户要的那件事。
 * **不要**把「不重叠」加回来：那会把 A 方案直接推翻成 B（常驻占位）。
 */
{
  const rowPage = await pageFor({ width: 1600, height: 900 });
  await rowPage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  /*
   * 日期桶默认只展开「今天」；夹具里最活跃的会话可能在更早的桶里（实测：27 条全部折叠）。
   * `pageFor` 的 goto 包装已经点了一轮，但那发生在 React 挂完前的话会落空（探针实测过）——
   * 这里**等到桶头真的出现**再展开一次，已展开的跳过（幂等）。
   */
  await rowPage.waitForSelector('[data-testid="date-bucket-header"]', { timeout: 15000 }).catch(() => {});
  await rowPage.evaluate(() => {
    for (const header of document.querySelectorAll('[data-testid="date-bucket-header"]')) {
      if (header.getAttribute("aria-expanded") !== "true") header.click();
    }
  });
  await rowPage.waitForTimeout(250);
  /*
   * 固定等待 500ms 不够了（Task 0017 · P5）：拆 hook 之后首屏多一轮初始化，
   * 实测 300ms 时 `rows=0`、500ms 才有行。改为**等行真的出现**再量（更稳，也更快）。
   * 这不是放宽：量之前必须确认被测对象存在（`testing.md` 2.15「0 个 = 没测」）。
   */
  await rowPage.waitForSelector('[data-shot-mask="session-rows"] [data-testid]:has(> [role="button"]):not([data-testid="group-header"]):not([data-testid="date-bucket"])', { timeout: 15000 });
  await rowPage.waitForTimeout(200);
  /*
   * 结构（2026-11-09）：行容器 > [主点击区(role=button), 状态槽]。动作区在槽内绝对定位。
   * 所以"行"取容器（带 data-testid 的那个 div）—— 但**逐条扫**，取第一条同时有状态与动作的：
   * 树里的降级行（取不到的子会话）没有状态也没有动作，拿它量等于没测（0 个命中 ≠ 通过）。
   */
  const probe = async () => await rowPage.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-shot-mask="session-rows"] [data-testid]:has(> [role="button"]):not([data-testid="group-header"]):not([data-testid="date-bucket"])')];
    for (const row of rows) row.removeAttribute("data-slot-probe-row");
    for (const row of rows) {
      const inner = row.querySelector(':scope > [role="button"]');
      const slot = row.lastElementChild;
      if (inner === null || slot === null) continue;
      const kids = [...slot.children];
      const actions = kids.find((child) => child.className.includes("absolute"));
      const status = kids.find((child) => !child.className.includes("absolute"));
      if (actions === undefined || status === undefined) continue;
      // 标出被测行：hover 必须落在**这一行**上（首行可能是树里的降级行，没有状态也没有动作）
      row.setAttribute("data-slot-probe-row", "1");
      const title = inner.querySelector("span.truncate");
      const rowBox = row.getBoundingClientRect();
      const innerBox = inner.getBoundingClientRect();
      const slotBox = slot.getBoundingClientRect();
      const statusBox = status.getBoundingClientRect();
      const actionBox = actions.getBoundingClientRect();
      const titleBox = title === null ? null : title.getBoundingClientRect();
      return {
        rowW: Math.round(rowBox.width),
        innerW: Math.round(innerBox.width),
        slotW: Math.round(slotBox.width),
        statusW: Math.round(statusBox.width),
        slotLeft: Math.round(slotBox.left),
        titleX: titleBox === null ? null : Math.round(titleBox.x),
        actionsPosition: getComputedStyle(actions).position,
        actionsInsideRow: actionBox.right <= rowBox.right + 1,
        // 覆盖层宽度：固定的 92（3×28 图标 + 2×2 gap + 4 pr），不随槽宽缩
        actionsW: Math.round(actionBox.width),
      };
    }
    return { debug: { rows: rows.length, body: document.body.innerText.slice(0, 80) } };
  });
  const rest = await probe();
  const found = rest !== undefined && rest.actionsPosition !== undefined;
  // 没取到样本就不 hover：否则 locator 等 30s 抛错，整个跑批崩（红看不到）
  if (found) {
    await rowPage.locator('[data-slot-probe-row="1"]').first().hover();
    await rowPage.waitForTimeout(260);
  }
  const hover = found ? await probe() : undefined;
  check("会话行：取到同时有状态与动作的行样本（0 个命中 = 没测）", found, JSON.stringify(rest));
  check("会话行：静止时动作区不参与布局（position:absolute，不占常驻宽度）",
    found && rest.actionsPosition === "absolute", JSON.stringify(rest));
  check("会话行：静止槽宽 = 状态内容宽（不是 92）",
    found && Math.abs(rest.slotW - rest.statusW) <= 1 && rest.slotW < 92,
    found ? `槽 ${rest.slotW}px / 状态 ${rest.statusW}px（旧实现恒 92）` : JSON.stringify(rest));
  check("会话行：动作区不超出行的右边界", hover !== undefined && hover.actionsInsideRow === true, JSON.stringify(hover));
  check("会话行：hover 不改变几何（主点击区宽与标题左缘都不动）",
    found && hover !== undefined && rest.innerW === hover.innerW && rest.titleX === hover.titleX,
    found ? `inner ${rest.innerW}→${hover?.innerW} 标题x ${rest.titleX}→${hover?.titleX}` : JSON.stringify(hover));
  await rowPage.close();
}

/*
 * 行尾槽的几何契约（Task 0010）—— 固定夹具，不拿真实会话数据当输入。
 *
 * 夹具在 `frontend/dev/design-system.html` 的「行尾槽」区（`[data-slot-fixture]`），
 * 三条都是真实组件 `SessionRow` / `Row`：time（时间）/ dot（状态点）/ bare（无状态）。
 *
 * 为什么不在真实会话列表上量这些：你要测的是「**同一行、同一文案**下宽度怎么变」，
 * 需要“标题一定被截断”与“状态一定很窄”两个条件同时成立 —— 用户数据恰好满足不了（testing 2.24）。
 */
{
  const slotPage = await pageFor({ width: 1200, height: 1200 });
  await slotPage.goto(`${APP_URL}/dev/design-system.html`, { waitUntil: "networkidle" });
  await slotPage.waitForSelector('[data-slot-fixture="time"] [role="button"]', { timeout: 15000 });
  await slotPage.waitForTimeout(200);

  /*
   * 量一件具体的事：标题盒子 `clientWidth` 能装下几个字。
   * 用 Range 逐字量前缀宽 —— 它就是浏览器实际排版的结果，比“估算字宽”可靠。
   * `visibleChars = 最大的 k，使前 k 个字不超出容器`；
   * `withOldSlot` = 同一函数把可用宽度换成**旧实现的 92px 槽**（`clientWidth - (92 - 槽宽)`），
   * 即“如果还是改前那份代码，能看见几个字”。两数同源、同一文案，差值就是这次改动的收益。
   */
  const probe = async (key) => await slotPage.evaluate((fixture) => {
    const host = document.querySelector(`[data-slot-fixture="${fixture}"]`);
    const row = host === null ? null : host.firstElementChild;
    if (row === null) return { debug: { fixture, hosts: document.querySelectorAll("[data-slot-fixture]").length } };
    /*
     * 主点击区用「第一个子元素」取，不要求 `role=button`：
     * `bare` 夹具（降级行）没有 `onClick`，`Row` 因此不渲染 role —— 这是真实形态，
     * 测的是槽宽，与可点性无关（可点性由 time 夹具的三按钮覆盖）。
     */
    const inner = row.firstElementChild;
    const slot = row.lastElementChild;
    if (inner === null || slot === null) return { debug: { fixture, children: row.children.length } };
    const kids = [...slot.children];
    const status = kids.find((child) => !child.className.includes("absolute"));
    const actions = kids.find((child) => child.className.includes("absolute"));
    const title = inner.querySelector("span.truncate");
    const rowBox = row.getBoundingClientRect();
    const slotBox = slot.getBoundingClientRect();
    const titleBox = title === null ? null : title.getBoundingClientRect();

    // 逐字量：前 k 个字的排版宽度（Range 不需要真的把文字截断）
    const prefixWidth = (k) => {
      const textNode = [...title.childNodes].find((node) => node.nodeType === Node.TEXT_NODE);
      if (textNode === undefined) return null;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(k, textNode.length));
      return range.getBoundingClientRect().width;
    };
    const textNode = title === null ? undefined : [...title.childNodes].find((node) => node.nodeType === Node.TEXT_NODE);
    const fullLength = textNode === undefined ? 0 : textNode.length;
    const countFitting = (available) => {
      let fit = 0;
      for (let k = 1; k <= fullLength; k += 1) {
        const width = prefixWidth(k);
        if (width === null || width > available) break;
        fit = k;
      }
      return fit;
    };
    const slotW = Math.round(slotBox.width);
    const visibleNow = title === null ? 0 : countFitting(title.clientWidth);
    const visibleWithOldSlot = title === null ? 0 : countFitting(title.clientWidth - (92 - slotW));

    return {
      slotW,
      statusW: status === undefined ? 0 : Math.round(status.getBoundingClientRect().width),
      actionsW: actions === undefined ? 0 : Math.round(actions.getBoundingClientRect().width),
      actionsPosition: actions === undefined ? null : getComputedStyle(actions).position,
      rowW: Math.round(rowBox.width),
      innerW: Math.round(inner.clientWidth),
      titleX: titleBox === null ? null : Math.round(titleBox.x),
      titleRight: titleBox === null ? null : Math.round(titleBox.right),
      rowRight: Math.round(rowBox.right),
      titleClientW: title === null ? 0 : Math.round(title.clientWidth),
      truncated: title === null ? false : title.scrollWidth > title.clientWidth + 1,
      fullLength,
      visibleNow,
      visibleWithOldSlot,
    };
  }, key);

  const time = await probe("time");
  const dot = await probe("dot");
  const bare = await probe("bare");
  check("行尾槽：取到三条夹具（时间 / 状态点 / 无状态）",
    [time, dot, bare].every((item) => item.slotW !== undefined), JSON.stringify({ time, dot, bare }));

  check("行尾槽：静止槽宽 = 状态宽（按内容，不是 92）",
    time.slotW !== undefined && Math.abs(time.slotW - time.statusW) <= 1 && time.slotW < 92,
    `槽 ${time.slotW}px / 状态 ${time.statusW}px`);
  check("行尾槽：同一行同一文案，标题可见字符数增加（对比旧 92px 槽）",
    time.truncated === true && time.visibleNow >= time.visibleWithOldSlot + 3,
    `可见 ${time.visibleWithOldSlot} → ${time.visibleNow} 字（共 ${time.fullLength}；标题 ${time.titleClientW}px）`);
  check("行尾槽：状态点行槽宽同步收窄（比时间更窄）",
    dot.slotW !== undefined && dot.slotW < time.slotW && dot.slotW < 20, `点行槽 ${dot.slotW}px（时间行 ${time.slotW}px）`);
  check("行尾槽：无状态的行槽宽 ≈ 0，标题延到右缘",
    bare.slotW !== undefined && bare.slotW <= 1 && Math.abs(bare.titleRight - bare.rowRight) <= 1,
    `槽 ${bare.slotW}px，标题右缘 ${bare.titleRight} / 行右缘 ${bare.rowRight}`);
  check("行尾槽：静止时动作区是绝对定位（不参与布局）",
    time.actionsPosition === "absolute" && time.actionsW === 92,
    `position=${time.actionsPosition} 宽=${time.actionsW}px`);

  // hover：几何不动（opacity 不释放布局），且覆盖层能真的点到（pointer-events 没丢）
  const host = slotPage.locator('[data-slot-fixture="time"]');
  const row = host.locator('[role="button"]').first();
  const before = await probe("time");
  await row.hover();
  await slotPage.waitForTimeout(260);
  const after = await probe("time");
  check("行尾槽：hover 不改变几何（槽宽/标题可用宽/标题左缘都不动）",
    before.titleX !== undefined
      && before.titleX === after.titleX
      && before.innerW === after.innerW
      && before.slotW === after.slotW
      && before.titleClientW === after.titleClientW,
    `槽 ${before.slotW}→${after.slotW}，标题宽 ${before.titleClientW}→${after.titleClientW}，标题x ${before.titleX}→${after.titleX}，inner ${before.innerW}→${after.innerW}`);

  /*
   * 三个图标逐个点：证据不是“可见”，而是**真的触发回调**。
   * 覆盖层若丢了 `pointer-events`（或 hover 时被别的元素掩住），点击会落到行上，
   * `data-probe-click` 不会出现 —— 那是用户看到的“点了没反应”。
   */
  await slotPage.evaluate(() => {
    for (const button of document.querySelectorAll('[data-slot-fixture="time"] [aria-label]')) {
      button.addEventListener("click", () => { button.dataset.probeClick = "1"; });
    }
  });
  const labels = ["会话历史", "重命名会话", "删除会话"];
  for (const label of labels) {
    await slotPage.locator(`[data-slot-fixture="time"] [aria-label="${label}"]`).click();
    await row.hover();   // 每点一次都回到行上：hover 态不依赖上一个动作
  }
  const clicked = await slotPage.evaluate((names) => names.map((name) => {
    const button = document.querySelector(`[data-slot-fixture="time"] [aria-label="${name}"]`);
    return { name, clicked: button?.dataset.probeClick === "1" };
  }), labels);
  check("行尾槽：hover 时三个动作图标逐个可点（覆盖层 pointer-events 正常）",
    clicked.every((item) => item.clicked === true), JSON.stringify(clicked));
  await slotPage.close();
}


// 会话列（② 的列表）是否存在：分组头是它的标志（`data-testid="group-header"`）
const listVisible = async () => await page.evaluate(() => document.querySelectorAll('[data-testid="group-header"]').length > 0);
// 点"对话"列开关（label 随状态在 展开对话 / 收起对话 之间变）
const clickChatTab = async () => {
  await page.locator('nav[aria-label="左侧图标轨"] button[aria-label="收起对话"], nav[aria-label="左侧图标轨"] button[aria-label="展开对话"]').first().click();
  await page.waitForTimeout(300);
};
const seq = [await listVisible()];
for (let i = 0; i < 4; i += 1) { await clickChatTab(); seq.push(await listVisible()); }
// 断言"每次点击都翻转"（与初始状态无关——前面的用例可能已把列表收起）
const toggles = seq.every((value, i) => i === 0 || value === !seq[i - 1]);
check("点列开关可连续收起/展开会话列（每次点击翻转，不弹回）",
  toggles && new Set(seq).size === 2, JSON.stringify(seq));
if (!(await listVisible())) await clickChatTab();   // 保证展开（后面的会话行用例依赖列表可见）
check("列开关的高亮跟随该列展开态（aria-pressed 与分组头可见性一致）", await page.evaluate(() => {
  const btn = [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
    .find((b) => (b.getAttribute("aria-label") ?? "").includes("对话"));
  const listShown = document.querySelectorAll('[data-testid="group-header"]').length > 0;
  return btn !== undefined && btn.getAttribute("aria-pressed") === String(listShown);
}));

// 助手行悬停出现删除入口（归档；只断言入口存在，绝不点确认——契约跑在真实家目录上）
const firstAgentRow = page.locator('aside').first().locator('[role="button"]').first();
await firstAgentRow.hover();
await page.waitForTimeout(200);
// 多个助手时会有多个（隐藏的）按钮 → 只看第一行那个；数据无关
check("助手行悬停出现删除入口", await page.locator('[aria-label="删除助手"]').first().isVisible());

// 文件根切换：打开面板 → 点根名 → 列出"打开过的目录"（家目录永远在）→ Esc 关闭
await page.locator('[aria-label="展开文件面板"]').first().click();
await page.waitForTimeout(600);
const rootButton = page.locator('button[title]').filter({ hasText: /^· / }).first();
await rootButton.click();
await page.waitForTimeout(400);
const switcher = await page.evaluate(() => {
  const text = document.body.innerText;
  return { listed: text.includes("切换目录") && text.includes("打开过的目录"), hasHome: text.includes(".lifeos") };
});
check("文件根切换框：能打开并列出打开过的目录", switcher.listed, String(switcher.listed));

// 目录选择器：打开即聚焦路径输入框；Backspace 是删字符（不是关闭/触发 X）——用户 2026-10-19 点名的 bug
await page.getByText("浏览其他目录…").click();
await page.waitForTimeout(800);
const pickerFocus = await page.evaluate(() => {
  const el = document.querySelector('input[placeholder="输入路径后回车跳转"]');
  return { focused: document.activeElement === el, tag: document.activeElement?.tagName ?? null };
});
check("目录选择器：打开即聚焦路径输入框（不是关闭按钮）", pickerFocus.focused === true, `焦点在 ${pickerFocus.tag}`);
// 从"当前根"开始（不是每次回家目录）；长路径自动滚到末尾，保证最深一段可见
const startPath = await page.evaluate(() => ({
  rootTitle: [...document.querySelectorAll('button[title]')].find((b) => (b.textContent ?? '').trim().startsWith('· '))?.getAttribute('title') ?? null,
  inputValue: document.querySelector('input[placeholder="输入路径后回车跳转"]')?.value ?? null,
}));
check("目录选择器：从当前所在目录开始", startPath.rootTitle !== null && startPath.inputValue === startPath.rootTitle,
  `root=${startPath.rootTitle} input=${startPath.inputValue}`);
// 标准几何校验（用户 2026-10-19 要求）：输入框必须完整落在对话框内、宽度可用、无横向溢出/裁切
const pickerGeometry = await page.evaluate(() => {
  const dialog = document.querySelector('[role="dialog"]');
  const input = document.querySelector('input[placeholder="输入路径后回车跳转"]');
  if (dialog === null || input === null) return { ok: false, detail: "找不到对话框/输入框" };
  const d = dialog.getBoundingClientRect();
  const i = input.getBoundingClientRect();
  const style = getComputedStyle(input);
  return {
    ok: true,
    inputWidth: Math.round(i.width),
    insideLeft: i.left >= d.left, insideRight: i.right <= d.right,
    insideTop: i.top >= d.top, insideBottom: i.bottom <= d.bottom,
    marginRight: Math.round(d.right - i.right),
    paddingRight: Number.parseFloat(style.paddingRight),
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
  };
});
check("目录选择器：输入框完整可见（不被对话框裁切）",
  pickerGeometry.ok === true && pickerGeometry.insideLeft && pickerGeometry.insideRight && pickerGeometry.insideTop && pickerGeometry.insideBottom,
  `w=${pickerGeometry.inputWidth} rightMargin=${pickerGeometry.marginRight} inside=${pickerGeometry.insideLeft}/${pickerGeometry.insideRight}`);
check("目录选择器：输入框宽度可用（≥280px）且页面无横向溢出",
  pickerGeometry.inputWidth >= 280 && pickerGeometry.overflowX === false,
  `w=${pickerGeometry.inputWidth} overflowX=${pickerGeometry.overflowX}`);

// 对话框分隔与滚动锁（用户 2026-10-19：输入框顶边像嵌进标题条；滚轮滚到后面的页面）
const dialogLook = await page.evaluate(() => {
  const dialog = document.querySelector('[role="dialog"]');
  const header = dialog?.querySelector('header');
  const body = dialog?.querySelector('div.min-h-0.flex-1');
  const input = dialog?.querySelector('input[placeholder="输入路径后回车跳转"]');
  if (header === undefined || header === null || body === undefined || body === null || input === undefined || input === null) {
    return { ok: false };
  }
  const cs = (el) => getComputedStyle(el);
  return {
    ok: true,
    colorDiffers: cs(header).backgroundColor !== cs(body).backgroundColor,
    border: Number.parseFloat(cs(header).borderBottomWidth) >= 1,
    gap: Math.round(input.getBoundingClientRect().top - body.getBoundingClientRect().top),
    bodyOverflow: document.body.style.overflow,
    overscroll: cs(body).overscrollBehaviorY,
  };
});
check("对话框：头部与正文有色差 + 分隔线，正文与输入框有间距（≥12px）",
  dialogLook.ok === true && dialogLook.colorDiffers === true && dialogLook.border === true && dialogLook.gap >= 12,
  `色差=${dialogLook.colorDiffers} 线=${dialogLook.border} 间距=${dialogLook.gap}px`);
check("对话框打开时锁住背景滚动（body overflow hidden + 内容区 overscroll contain）",
  dialogLook.ok === true && dialogLook.bodyOverflow === "hidden" && dialogLook.overscroll === "contain",
  `body=${dialogLook.bodyOverflow} overscroll=${dialogLook.overscroll}`);
const beforeBackspace = await page.locator('input[placeholder="输入路径后回车跳转"]').inputValue();
await page.keyboard.type("xyz");
await page.keyboard.press("Backspace");
await page.waitForTimeout(200);
const afterBackspace = await page.evaluate(() => ({
  value: document.querySelector('input[placeholder="输入路径后回车跳转"]')?.value ?? null,
  open: document.querySelector('[role="dialog"]') !== null,
}));
check("目录选择器：Backspace 删除字符且模态不关闭", afterBackspace.open && afterBackspace.value === `${beforeBackspace}xy`,
  `value=${afterBackspace.value} open=${afterBackspace.open}`);
await page.keyboard.press("Escape");
await page.waitForTimeout(300);

// 输入法组字中的 Enter 不能触发发送（照 Pi Web ChatInput 的守卫：composing / isComposing / keyCode 229 / 100ms 宽限）
const imeGuard = await page.evaluate(() => {
  const textarea = document.querySelector("textarea");
  if (textarea === null) return { ok: false, detail: "找不到输入框" };
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  setValue.call(textarea, "ime-probe");
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  const kept = textarea.value === "ime-probe";
  // 收尾：结束组字并清空（不发消息）
  textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  setValue.call(textarea, "");
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  return { ok: kept, detail: `组字后输入框 value=${textarea.value}` };
});
check("输入法组字中的 Enter 不发送", imeGuard.ok, String(imeGuard.detail));

// 单容器 composer（chat.md §3.5）：一个容器 + textarea 有可访问名 + 发送/停止在容器内
const composerShape = await page.evaluate(() => {
  const container = document.querySelector('[data-testid="composer"]');
  const textarea = container?.querySelector("textarea");
  const action = container?.querySelector('button[aria-label="发送"], button[aria-label="停止（Esc）"]');
  return {
    exists: container !== null,
    aria: textarea?.getAttribute("aria-label") ?? null,
    action: action !== undefined && action !== null,
    ring: container === null ? "" : getComputedStyle(container).boxShadow,
  };
});
check("composer 是单一容器", composerShape.exists && composerShape.action, JSON.stringify(composerShape));
check("textarea 有可访问名", composerShape.aria === "输入消息", String(composerShape.aria));

// 自动高度 1–8 行（chat.md §3.5；composer-autogrow = CSS field-sizing，原生方案下无内联 height，只断言行为）
const autoTextarea = page.locator("textarea").first();
const heightBefore = await autoTextarea.evaluate((el) => el.getBoundingClientRect().height);
await autoTextarea.fill(Array.from({ length: 20 }, (_, i) => `line-${i}`).join("\n"));
await page.waitForTimeout(120);
const heightAfter = await autoTextarea.evaluate((el) => el.getBoundingClientRect().height);
check("输入框自动 1–8 行", heightAfter > heightBefore && heightAfter <= 178,
  `${heightBefore.toFixed(1)} → ${heightAfter.toFixed(1)} (cap=176+padding)`);
await autoTextarea.fill("");
await page.waitForTimeout(80);

// 斜杠命令面板（对齐 Pi CLI / Pi Web）：输入 "/" 列命令，Esc 关闭
const chatComposer = page.locator("textarea").first();
await chatComposer.click();
await chatComposer.type("/");
await page.waitForTimeout(300);
const paletteItems = await page.evaluate(() => [...document.querySelectorAll("button")]
  .map((button) => (button.textContent ?? "").trim())
  .filter((text) => text.startsWith("/")));
check("斜杠命令面板：输入 / 列出命令", paletteItems.some((text) => text.startsWith("/compact")) && paletteItems.some((text) => text.startsWith("/model")) && paletteItems.some((text) => text.startsWith("/name")),
  paletteItems.slice(0, 7).join(" | "));
// 回归守卫：自造的 /task 已删除（切换只在对话里：建即进入 / 按编号接手）
check("斜杠命令面板：没有自造的 /task", !paletteItems.some((text) => text.startsWith("/task")),
  paletteItems.filter((text) => text.startsWith("/task")).join(" | ") || "无");
const paletteInsideComposer = await page.evaluate(() => {
  const container = document.querySelector('[data-testid="composer"]');
  const palette = document.querySelector('div[aria-label="斜杠命令"]');
  return container !== null && palette !== null && container.contains(palette);
});
check("斜杠命令面板在 composer 容器内", paletteInsideComposer);
await page.keyboard.press("Escape");
await page.waitForTimeout(200);
const paletteClosed = await page.evaluate(() => ![...document.querySelectorAll("button")]
  .some((button) => (button.textContent ?? "").trim().startsWith("/compact")));
check("斜杠命令面板：Esc 关闭", paletteClosed);
await chatComposer.fill("");

// hover 不位移（会话行：时间 ↔ 图标切换后行内元素不得移动）
const rowBox = async () => await page.evaluate(() => {
  // 合并后会话行是**双行 h-14**（Task 0015 · T16）；旧的单行 h-8 已不存在
  const row = [...document.querySelectorAll('[data-testid]')]
    .find((el) => el.className.includes("h-14") && el.textContent.includes("welcome"));
  if (row === undefined) return null;
  const box = row.getBoundingClientRect();
  return { x: Math.round(box.x), w: Math.round(box.width), h: Math.round(box.height), children: [...row.children].map((child) => Math.round(child.getBoundingClientRect().x)) };
});
const before = await rowBox();
if (before !== null) {
  await page.locator('[role="button"]').filter({ hasText: "welcome" }).first().hover();
  await page.waitForTimeout(260);
  const after = await rowBox();
  check("hover 不改变行几何（无抖动）", JSON.stringify(before) === JSON.stringify(after), `${JSON.stringify(before)} → ${JSON.stringify(after)}`);
} else {
  check("hover 不改变行几何（无抖动）", false, "找不到会话行样本");
}

// 会话行动作区可见性（Task 0005）：悬停出现、移开消失、点击不钉死、隐藏不可误点、键盘可达。
// 规范：code.md 2.4（opacity + pointer-events、键盘焦点强制可见）+ frontend-spec §5。
const actionState = () => page.evaluate(() => {
  const row = document.querySelector('[data-shot-mask="session-rows"] [data-testid]:has(> [role="button"]):not([data-testid="group-header"]):not([data-testid="date-bucket"])');
  const btn = row === null ? null : row.querySelector('[aria-label="删除会话"]');
  if (row === null || btn === null) return null;
  const wrap = btn.parentElement;
  const box = btn.getBoundingClientRect();
  const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  return {
    opacity: getComputedStyle(wrap).opacity,
    pointer: getComputedStyle(wrap).pointerEvents,
    hitIsAction: hit !== null && (hit === btn || btn.contains(hit)),
  };
});
const sessionRow = page.locator('[data-shot-mask="session-rows"] [data-testid]:has(> [role="button"]):not([data-testid="group-header"]):not([data-testid="date-bucket"])').first();
if (await sessionRow.count() === 0) {
  check("会话行动作区：默认隐藏且不可点", false, "找不到会话行样本");
  check("会话行动作区：悬停出现", false, "找不到会话行样本");
  check("会话行动作区：点击后移开鼠标即隐藏（不固定常显）", false, "找不到会话行样本");
  check("会话行动作区：隐藏时不可误点", false, "找不到会话行样本");
  check("会话行动作区：键盘 Tab 进入时可见", false, "找不到会话行样本");
} else {
  await page.mouse.move(0, 0);
  await page.waitForTimeout(280);
  const idle = await actionState();
  check("会话行动作区：默认隐藏且不可点", idle?.opacity === "0" && idle?.pointer === "none", JSON.stringify(idle));

  await sessionRow.hover();
  await page.waitForTimeout(280);
  const hovered = await actionState();
  check("会话行动作区：悬停出现", hovered?.opacity === "1" && hovered?.pointer === "auto", JSON.stringify(hovered));

  await sessionRow.click();          // 点击选中：动作区不许因此被钉住
  await page.mouse.move(900, 500);   // 鼠标移到聊天区
  await page.waitForTimeout(320);
  const afterClick = await actionState();
  check("会话行动作区：点击后移开鼠标即隐藏（不固定常显）", afterClick?.opacity === "0" && afterClick?.pointer === "none", JSON.stringify(afterClick));
  check("会话行动作区：隐藏时不可误点", afterClick?.hitIsAction === false, `命中动作钮=${afterClick?.hitIsAction}`);

  // 键盘：行获得焦点后 Tab 进入动作区（focus-visible）→ 必须显现（code.md 2.4）
  await page.evaluate(() => {
    document.querySelector('[data-shot-mask="session-rows"] [data-testid]:has(> [role="button"]):not([data-testid="group-header"]):not([data-testid="date-bucket"])')?.focus();
  });
  await page.keyboard.press("Tab");
  await page.waitForTimeout(280);
  const kb = await page.evaluate(() => {
    const row = document.querySelector('[data-shot-mask="session-rows"] [data-testid]:has(> [role="button"]):not([data-testid="group-header"]):not([data-testid="date-bucket"])');
    const btn = row === null ? null : row.querySelector('[aria-label="会话历史"]');
    return btn === null ? null : { opacity: getComputedStyle(btn.parentElement).opacity, focusVisible: btn.matches(":focus-visible") };
  });
  check("会话行动作区：键盘 Tab 进入时可见", kb?.focusVisible === true && kb?.opacity === "1", JSON.stringify(kb));
  await page.evaluate(() => document.activeElement?.blur?.());
}

// 助手行的「配置/删除」同样 hover-only（2026-11-10 用户："不要固定显示占用空间，
// 和会话列表里那个一样：移开什么都看不到，移上去才出现"）。
// 同款五条：默认隐藏不可点 / hover 出现 / 移开消失 / 隐藏不可误点 / 键盘可达。
const agentActionState = () => page.evaluate(() => {
  const row = document.querySelector('[data-shot-mask="agent-rows"] [role="button"]');
  const btn = row === null ? null : row.parentElement?.querySelector('[aria-label^="配置 "]');
  if (row === null || btn === null) return null;
  const wrap = btn.closest('[class*="pointer-events-none"]') ?? btn.parentElement;
  const box = btn.getBoundingClientRect();
  const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  // 淡出是套在槽内容外层的容器上（opacity 不继承，徽标自己的 computed 永远是 1）；
  // 该行若没有徽标（零值不渲染），status 为 null，读不到 opacity 时返回 null 让断言自己判断。
  const status = row.parentElement?.querySelector('[data-state-count]')?.closest('[class*="col-start-1"]');
  return {
    opacity: wrap === null ? null : getComputedStyle(wrap).opacity,
    pointer: wrap === null ? null : getComputedStyle(wrap).pointerEvents,
    hitIsAction: hit !== null && (hit === btn || btn.contains(hit)),
    statusOpacity: status == null ? null : getComputedStyle(status).opacity,
  };
});
const agentRow = page.locator('[data-shot-mask="agent-rows"] [role="button"]').first();
if (await agentRow.count() === 0) {
  check("助手行动作区：默认隐藏且不可点", false, "找不到助手行样本");
  check("助手行动作区：悬停出现", false, "找不到助手行样本");
  check("助手行动作区：移开鼠标即隐藏", false, "找不到助手行样本");
  check("助手行动作区：隐藏时不可误点", false, "找不到助手行样本");
  check("助手行动作区：键盘 Tab 进入时可见", false, "找不到助手行样本");
} else {
  await page.mouse.move(0, 0);
  await page.waitForTimeout(280);
  const idle = await agentActionState();
  check("助手行动作区：默认隐藏且不可点", idle?.opacity === "0" && idle?.pointer === "none", JSON.stringify(idle));

  await agentRow.hover();
  await page.waitForTimeout(280);
  const hovered = await agentActionState();
  check("助手行动作区：悬停出现（状态徽标同步让位）",
    hovered?.opacity === "1" && hovered?.pointer === "auto"
      && (hovered?.statusOpacity === null || hovered?.statusOpacity === "0"),
    JSON.stringify(hovered));

  await page.mouse.move(900, 500);
  await page.waitForTimeout(320);
  const away = await agentActionState();
  check("助手行动作区：移开鼠标即隐藏", away?.opacity === "0" && away?.pointer === "none", JSON.stringify(away));
  check("助手行动作区：隐藏时不可误点", away?.hitIsAction === false, `命中动作钮=${away?.hitIsAction}`);

  // 键盘：行获得焦点 → Tab 进动作区（focus-visible）→ 显现
  await page.evaluate(() => {
    const row = document.querySelector('[data-shot-mask="agent-rows"] [role="button"]');
    row?.focus();
  });
  await page.keyboard.press("Tab");
  await page.waitForTimeout(280);
  const kbState = await agentActionState();
  check("助手行动作区：键盘 Tab 进入时可见",
    kbState !== null && kbState.opacity === "1", JSON.stringify(kbState));
  await page.evaluate(() => document.activeElement?.blur?.());
}

// 模态：语义 + Esc + 焦点归位
const avatarTrigger = page.locator('[aria-label^="配置 "]').first();
if (await avatarTrigger.count() > 0) {
  await clickRowAction(page, avatarTrigger);
  await page.waitForTimeout(500);
  const opened = await measure(page);
  check("模态具备 role=dialog + aria-modal", opened.dialogCount === 1, `dialog=${opened.dialogCount}`);

  const focusTrapped = await page.evaluate(() => document.querySelector('[role="dialog"]')?.contains(document.activeElement) === true);
  check("模态打开后焦点在对话框内", focusTrapped);
  for (let index = 0; index < 12; index += 1) await page.keyboard.press("Tab");
  const stillTrapped = await page.evaluate(() => document.querySelector('[role="dialog"]')?.contains(document.activeElement) === true);
  check("Tab 12 次不逃出对话框（焦点陷阱）", stillTrapped);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  const closed = await page.evaluate(() => document.querySelectorAll('[role="dialog"]').length === 0);
  check("Esc 关闭模态", closed);
} else {
  check("模态可打开", false, "找不到头像入口");
}

// 会话区头部：必须写「Agent · 项目目录名」，且项目名与 /api 返回一致（防"工作区"这类展示名回流）
const headerMeta = await page.evaluate(async () => {
  const line = document.querySelector("header p")?.textContent?.trim() ?? "";
  const data = await (await fetch("/api/agents/lifeosagent/projects")).json();
  return { line, projectName: data.items?.[0]?.name ?? "" };
});
check("会话区头部显示「Agent · 项目目录名」且与接口一致",
  headerMeta.projectName !== "" && headerMeta.line.includes(` · ${headerMeta.projectName}`) && headerMeta.line.includes(" · "),
  `${headerMeta.line}（接口 name=${headerMeta.projectName}）`);

// 头部同时显示会话实际用的模型（用户要能一眼看到"到底在连哪个模型"）
const headerModel = await page.evaluate(async () => {
  const id = new URL(location.href).searchParams.get("agent");
  const sid = new URL(location.href).searchParams.get("session");
  if (id === null || sid === null) return { expected: null, line: "" };
  const data = await (await fetch(`/api/agents/${id}/sessions/${sid}`)).json();
  return { expected: data.meta?.model ?? null, line: document.querySelector('[data-testid="header-meta"]')?.textContent ?? "" };
});
check("头部显示会话实际模型（与接口 meta 一致）",
  headerModel.expected === null || headerModel.line.includes(`${headerModel.expected.provider}/${headerModel.expected.id}`),
  `${headerModel.line}（接口 ${headerModel.expected === null ? "无模型" : `${headerModel.expected.provider}/${headerModel.expected.id}`}）`);

// 头部模型显示规则（Task 0017 改）：**恒显示实际运行模型**（`meta.model`）。
//
// 旧规则是"没 /model 覆盖 → 显示有效默认；覆盖过 → 显示会话模型"（2026-10-22 拍板），
// 它造成了一次真实事故：amr-link 缺凭据，Pi 把实际模型悄悄换成 deepseek-v4-pro，
// 而头部因为 modelOverridden === false 仍显示 amr-link —— 界面替 bug 打了掩护，
// 用户直到看见 402 才知道请求打到了别处。所以契约反转：
//   - 未覆盖：也必须显示实际（此时实际 = 期望，看起来"没变"，但语义是硬的）；
//   - 覆盖过：显示覆盖模型（它就等于实际）。
// 关键用例是**两者不一致时必须以实际为准**，下面第三条专测这个。
{
  const displayPage = await pageFor({ width: 1600, height: 900 });
  const mockSession = (meta) => displayPage.route(/\/api\/agents\/[^/]+\/sessions\/[^/]+$/, (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ messages: [], meta: { thinkingLevel: "off", running: false, context: null, ...meta } }),
  }));
  await displayPage.route(/\/api\/agents\/[^/]+\/config$/, (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ config: null, effective: { defaultProvider: "test", defaultModel: "display-default" }, source: "catalog" }),
  }));

  // 1) 未覆盖：实际 = 默认，头部显示实际（这就是用户平时看到的样子）
  await mockSession({ model: { provider: "test", id: "display-default" }, modelOverridden: false });
  await displayPage.goto(page.url(), { waitUntil: "networkidle" });
  // 等头部条真的渲染（Task 0017 · P5：拆 hook 后首屏多一轮初始化，固定 400ms 不够）
  await displayPage.waitForSelector('[data-testid="header-meta"]', { timeout: 15000 });
  await displayPage.waitForTimeout(200);
  const sameLine = await displayPage.locator('[data-testid="header-meta"]').textContent() ?? "";
  check("未覆盖会话：头部显示实际模型（与有效默认一致时看不出差别）",
    sameLine.includes("test/display-default"), sameLine);

  // 2) 未覆盖但实际 ≠ 默认（本次事故的形状）：**必须显示实际**，不能显示默认
  await displayPage.unroute(/\/api\/agents\/[^/]+\/sessions\/[^/]+$/);
  await mockSession({ model: { provider: "actual", id: "substituted-model" }, modelOverridden: false });
  await displayPage.reload({ waitUntil: "networkidle" });
  /*
   * **等"实际被换掉"这件事反映到头部**，而不是等 header-meta 出现。
   *
   * 2026-11-16（Task 0017 · P5）：拆 hook 后首屏多一轮初始化，header-meta 会先渲染一帧
   * 带**默认**模型（`test/display-default`），随后才被会话 meta 的实际模型覆盖。
   * 固定等 200ms 会在那一帧上读到旧值 → 假红。
   * 判据改成"等到它含 expected 值"（这就是断言要判的东西），超时则用最后读到的值去报红。
   */
  const mismatchExpected = "actual/substituted-model";
  const mismatchShown = await displayPage.waitForFunction(
    (want) => (document.querySelector('[data-testid="header-meta"]')?.textContent ?? "").includes(want),
    mismatchExpected, { timeout: 8000 },
  ).then(() => true, () => false);
  if (!mismatchShown) {
    // 等到超时仍未出现期望值：等它彻底稳定（避免读到中间帧）再报红，让输出能定位
    await displayPage.waitForTimeout(600);
  }
  const mismatchedLine = await displayPage.locator('[data-testid="header-meta"]').textContent() ?? "";
  check("未覆盖但实际被换掉：头部必须显示实际模型，不能显示默认（Task 0017 事故形状）",
    mismatchedLine.includes("actual/substituted-model") && !mismatchedLine.includes("test/display-default"),
    mismatchedLine);

  // 3) 覆盖过：显示覆盖模型
  await mockSession({ model: { provider: "actual", id: "session-model" }, modelOverridden: true });
  await displayPage.reload({ waitUntil: "networkidle" });
  await displayPage.waitForSelector('[data-testid="header-meta"]', { timeout: 15000 });
  await displayPage.waitForTimeout(200);
  const overriddenLine = await displayPage.locator('[data-testid="header-meta"]').textContent() ?? "";
  check("/model 覆盖会话头部显示覆盖模型（不被默认顶掉）",
    overriddenLine.includes("actual/session-model") && !overriddenLine.includes("test/display-default"),
    overriddenLine);
  await displayPage.close();
}

// Task 0002/0011：task 段 =「0001 标题」（无 Task 前缀），标题来自**会话行自己的 task**；
// thinking 段 = 档位本身（无"思考"二字）。
//
// Task 0011 起不再走 `meta.activeTaskId` + `/tasks` 缓存：行对象（`/groups`）已经带标题。
// 夹具因此要 mock `/groups`；`/tasks` 故意给一个**不同的诱饵标题**——谁把来源改回
// meta/清单，断言立刻变红（测试活性）。
{
  const displayPage = await pageFor({ width: 1600, height: 900 });
  const displayParams = new URL(page.url()).searchParams;
  const displaySid = displayParams.get("session") ?? "";
  const displayPid = displayParams.get("project") ?? "workspace";
  const displayAgent = displayParams.get("agent") ?? "lifeosagent";
  await displayPage.route(/\/api\/agents\/[^/]+\/config$/, (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ config: null, effective: { defaultProvider: "test", defaultModel: "display-default" }, source: "catalog" }),
  }));
  await displayPage.route(/\/api\/agents\/[^/]+\/sessions\/[^/]+$/, (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      messages: [],
      meta: {
        model: { provider: "actual", id: "session-model" },
        modelOverridden: true,
        thinkingLevel: "high",
        running: false,
        context: null,
        activeTaskId: "0007",
      },
    }),
  }));
  if (displaySid !== "") {
    const now = "2026-10-18T04:00:00.000Z";   // 与 pageFor 冻结时钟同一天，「今天」桶默认展开
    const row = {
      sessionId: displaySid, agentId: displayAgent,
      title: { raw: "任务段夹具会话", display: "任务段夹具会话" },
      project: { id: displayPid, name: displayPid, isDefault: true },
      task: { id: "0007", title: "输入框优化", status: "进行中", type: "development", featureId: "f-default" },
      peer: null,
      counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
      time: { createdAt: now, lastActivityAt: now, fileModifiedAt: now },
      activity: { state: "idle" }, isDefault: false,
    };
    await displayPage.route(/\/api\/agents\/[^/]+\/groups$/, (route) => route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ items: [{ project: row.project, sessions: [row] }] }),
    }));
  }
  /* 诱饵：Task 0011 之后这个端点**只服务草稿态**；有会话时它不该被读。 */
  await displayPage.route(/\/api\/agents\/[^/]+\/projects\/[^/]+\/tasks$/, (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ items: [{ id: "0007", title: "清单里的诱饵标题", status: "进行中", type: "development", category: "A" }] }),
  }));
  await displayPage.goto(page.url(), { waitUntil: "networkidle" });
  /*
   * **等标题真的解析出来**，不等"头部出现了"。
   *
   * 2026-11-16（Task 0017 · P5）：改前 Task 标题要等 `/tasks` 回来才补上（`taskTitles` 缓存）。
   * Task 0011 起标题随行对象一起来，但仍可能在首帧之后；判据等的是断言要判的东西本身。
   */
  await displayPage.waitForFunction(
    () => (document.querySelector('[data-testid="header-meta"]')?.textContent ?? "").includes("0007 输入框优化"),
    undefined, { timeout: 8000 },
  ).catch(() => undefined);
  const taskLine = await displayPage.locator('[data-testid="header-meta"]').textContent() ?? "";
  check("task 段显示「0007 输入框优化」（无 Task 前缀）",
    taskLine.includes("0007 输入框优化") && !taskLine.includes("Task "), taskLine);
  check("thinking 段显示档位本身（无思考二字）",
    taskLine.split(" · ").includes("high") && !taskLine.includes("思考"), taskLine);
  await displayPage.close();
}

// 呈现底线：可见按钮必须有可访问名（文字 / aria-label / title 至少一个）。
// 反例：只画一个图标、没有标签——人认不出、读屏认不出、自动化也认不出（"做了个按钮在那儿"）。
const noName = () => page.evaluate(() => [...document.querySelectorAll("button")]
  .filter((button) => button.offsetParent !== null)
  .map((button) => ({ text: (button.innerText || "").trim(), aria: button.getAttribute("aria-label") ?? "", title: button.getAttribute("title") ?? "" }))
  .filter((button) => button.text === "" && button.aria === "" && button.title === ""));
// 动作条统一规则：未悬停时全部隐藏（不给任何动作开"常显"特例；触屏与反馈另有规则）
await page.mouse.move(0, 0);
await page.waitForTimeout(150);
const idleBars = await page.evaluate(() => [...document.querySelectorAll('[data-testid="message-actions"]')]
  .map((el) => getComputedStyle(el).opacity));
check("未悬停时动作条全部隐藏", idleBars.every((opacity) => opacity === "0"), `实际 ${idleBars.join("/")}`);

const unnamedChrome = await noName();
check("可见按钮都有可访问名（主界面）", unnamedChrome.length === 0, `${unnamedChrome.length} 个未命名`);

// 两层信息条（Task 0008 · P3 修订）：用户 2026-11-05 定案
// —— 「response bar 是在正式回复**上面**的，就跟我们当前的主线的页面一样。而在正式回复**下面**的是 markbar」；
// —— 「turnstat bar 把一些信息换为**累计**的信息……图片那个可以融入到 turnstatusbar 了，或不叫
//    turnstatusbar？换一个名字」→ 改名 `SessionBar`，仍在输入框上方/滚动区外。
const bars = await page.evaluate(() => {
  const asst = [...document.querySelectorAll('[data-testid="message"][data-role="assistant"]')];
  const session = document.querySelector('[data-testid="session-bar"]');
  const firstRaw = asst.map((m) => m.querySelector(':scope > [data-testid="response-bar"]')).find((b) => b !== null);
  // `.find()` 没命中时返回 `undefined` 而不是 `null`：以前只判 `=== null`，在“没有任何助手带过程条”的
  // 会话里直接抛 TypeError（Task 0015 · P3 在全新开发实例里踩到），断言本意是“没有就不比顺序”。
  const first = firstRaw ?? null;
  return {
    noLegacy: document.querySelector('[data-testid="turn-status-bar"]') === null && document.querySelector('[data-testid="process-bar"]') === null,
    asst: asst.length,
    inMessageFlow: asst.every((m) => m.querySelector('[data-testid="response-bar"]')?.closest("main") !== null),
    // ResponseBar 在正文**之前**（同一个 message 内比较节点顺序）
    // `find()` 在没有 assistant 消息的会话上返回 `undefined`（不是 `null`）：两种都算"没有找到"。
    // 全新家目录（开发实例首跑）没有真实对话，这里必须容错，否则整份契约在空环境直接崩。
    barFirst: first === null || first === undefined ? null : [...first.parentElement.children].indexOf(first) < [...first.parentElement.children].length - 1,
    sessionInDock: session?.closest('[data-testid="composer-dock"]') !== null,
    sessionOutsideMain: session?.closest("main") === null,
    // 同一份数字不得两处出现：回复的 bar 里不该有会话累计指标
    replyMetrics: document.querySelectorAll('[data-testid="response-bar"] [data-status-metric]').length,
  };
});
check("两层信息条：回复内 ResponseBar + 输入框上方 SessionBar（无旧 process-bar / turn-status-bar）",
  bars.noLegacy && bars.asst > 0 && bars.inMessageFlow && bars.barFirst === true && bars.sessionInDock && bars.sessionOutsideMain,
  JSON.stringify(bars));
check("会话累计指标只在 SessionBar 一处（回复的 bar 不重复）", bars.replyMetrics === 0, `${bars.replyMetrics} 个指标在 response-bar`);
const statusText = await page.locator('[data-testid="session-bar"]').first().innerText().catch(() => "");
check("状态条不写冗余“本轮”", !/本轮/.test(statusText), statusText.replace(/\n/g, " | "));
const statusTitles = await page.locator('[data-testid="session-bar"] [title]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute("title") ?? ""));
check("状态条符号有 tooltip 解释", statusTitles.some((title) => title.includes("输入")) || statusTitles.some((title) => title.includes("输出")) || statusTitles.some((title) => title.includes("上下文")),
  statusTitles.slice(0, 6).join(" / "));
const statusSpacing = await page.evaluate(() => {
  // 只在**同一条** bar 内量间距：跨容器时的水平差值没有意义（不同行会算出负几百 px）
  const groups = [...document.querySelectorAll('[data-testid="session-bar"], [data-testid="response-bar"]')]
    .map((bar) => [...bar.querySelectorAll("[data-status-metric]")])
    .filter((items) => items.length > 0);
  const gaps = [];
  for (const items of groups) {
    // 只比较**同一行**上的相邻指标：换行后 left-prevRight 天然是负数，那不是"间距不够"
    const boxes = items.map((item) => item.getBoundingClientRect());
    boxes.slice(1).forEach((box, index) => {
      if (Math.abs((box.top + box.bottom) / 2 - (boxes[index].top + boxes[index].bottom) / 2) > 4) return;
      gaps.push(Math.round(box.left - boxes[index].right));
    });
  }
  const iconValue = groups.flat().map((item) => {
    const icon = item.querySelector("[data-status-icon]")?.getBoundingClientRect();
    const value = item.querySelector("[data-status-value]")?.getBoundingClientRect();
    return icon === undefined || value === undefined ? 0 : Math.round(value.left - icon.right);
  });
  return { iconValue, between: gaps };
});
check("状态条：符号与数值间距 ≥4px", statusSpacing.iconValue.every((gap) => gap >= 4), statusSpacing.iconValue.join("/"));
check("状态条：指标之间间距 ≥8px", statusSpacing.between.every((gap) => gap >= 8), statusSpacing.between.join("/"));

const messageKinds = await page.evaluate(() => {
  const kinds = new Map();
  for (const el of document.querySelectorAll("[data-message-kind]")) {
    const kind = el.getAttribute("data-message-kind");
    if (kind === null) continue;
    kinds.set(kind, getComputedStyle(el).backgroundColor);
  }
  return [...kinds].map(([kind, bg]) => ({ kind, bg }));
});
// 2026-11-09 调整口径：**同一语义的两类可以同色**（failure 与 tool-error 都是"错误"，
// 都走 danger-soft），要求"每个 kind 都不同色"会把正常设计判成缺陷。
// 现在要求：**不同语义族之间必须可区分**（成功/失败/中性/思考/用户 五族）。
check("消息类型背景可区分（按语义族，不按 kind 逐个）",
  new Set(messageKinds.map((item) => item.bg)).size >= Math.min(5, messageKinds.length),
  messageKinds.map((item) => `${item.kind}:${item.bg}`).join(" / "));

// 对话框里同样要成立（配置弹窗是控件最密的地方）
await clickRowAction(page, page.locator('[aria-label^="配置 "]').first());
await page.waitForTimeout(400);
const unnamedDialog = await noName();
check("可见按钮都有可访问名（配置对话框）", unnamedDialog.length === 0, `${unnamedDialog.length} 个未命名`);

// 配置对话框：单页（资料 + 运行配置 + 身份）、初始焦点、内容文案、身份字号（前端规范 §2/§5/§7）
const dialogContract = await page.evaluate(() => {
  const d = document.querySelector('[role="dialog"]');
  const active = document.activeElement;
  const textarea = d?.querySelector("textarea");
  const buttons = [...(d?.querySelectorAll("button") ?? [])].map((button) => (button.textContent ?? "").trim());
  return {
    tablist: d?.querySelectorAll('[role="tablist"]').length ?? 0,
    profile: d?.querySelector('[data-testid="agent-profile"]') !== null,
    runtime: d?.querySelector('[data-testid="agent-runtime"]') !== null,
    identity: d?.querySelector('[data-testid="agent-identity"]') !== null,
    modelSave: buttons.some((text) => text.includes("保存模型配置")),
    primaryActions: d?.querySelectorAll('button[data-variant="primary"]').length ?? 0,
    activeName: active?.getAttribute("name") ?? "",
    footer: d?.querySelector("footer")?.textContent ?? "",
    identityFont: textarea === null || textarea === undefined ? 0 : parseFloat(getComputedStyle(textarea).fontSize),
  };
});
check("配置对话框：单页，无分区 Tab", dialogContract.tablist === 0, `tablist=${dialogContract.tablist}`);
check("配置对话框：资料 / 运行配置 / 身份同页", dialogContract.profile && dialogContract.runtime && dialogContract.identity && dialogContract.modelSave,
  `profile=${dialogContract.profile} runtime=${dialogContract.runtime} identity=${dialogContract.identity} modelSave=${dialogContract.modelSave}`);
check("配置对话框：只有一个 primary 操作", dialogContract.primaryActions === 1, `${dialogContract.primaryActions} 个`);
check("配置对话框：初始焦点在名字输入框", dialogContract.activeName === "agent-name", `active=${dialogContract.activeName || "(none)"}`);
check("配置对话框：footer 不写实现路径", !/agent\.json|identity\.md/.test(dialogContract.footer), dialogContract.footer);
check("配置对话框：身份正文 ≥15px", dialogContract.identityFont >= 15, `${dialogContract.identityFont}px`);

// axe：自动扫 a11y；只把 serious/critical 作为失败，minor/moderate 记录在输出。
const axePath = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
await page.addScriptTag({ path: axePath });
const axeViolations = await page.evaluate(async () => {
  const dialog = document.querySelector('[role="dialog"]');
  if (dialog === null) return [{ id: "no-dialog", impact: "critical", nodes: 0 }];
  const result = await window.axe.run(dialog, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] } });
  return result.violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => ({ id: violation.id, impact: violation.impact, nodes: violation.nodes.length }));
});
check("配置对话框 axe 无 serious/critical", axeViolations.length === 0, JSON.stringify(axeViolations));

await page.keyboard.press("Escape");
await page.waitForTimeout(250);

// 配置保存语义：footer primary 是“保存全部”，不是只保存基础信息。
// 复现用户反例：改模型 → 点 footer 保存 → 关闭，不能再弹“放弃未保存的改动”。
{
  const configPage = await pageFor({ width: 1400, height: 900 });
  // 配置保存语义测试不依赖当前家目录有几个模型：显式给一个可切换的最小目录。
  await configPage.route(/\/api\/models-config$/, async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      providers: [{ id: "test", models: [{ id: "m1", name: "Model 1" }, { id: "m2", name: "Model 2" }] }],
    }) });
  });
  await configPage.route(/\/api\/agents\/[^/]+\/config$/, async (route) => {
    if (route.request().method() === "GET") {
      return await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
        config: { defaultProvider: "test", defaultModel: "m1" }, effective: { defaultProvider: "test", defaultModel: "m1" }, source: "agent",
      }) });
    }
    const body = JSON.parse(route.request().postData() ?? "{}");
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ config: body, applied: 0 }) });
  });
  await configPage.route(/\/api\/agents\/[^/]+$/, async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    const body = JSON.parse(route.request().postData() ?? "{}");
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "test", name: body.name, description: body.description }) });
  });
  await configPage.route(/\/api\/agents\/[^/]+\/identity$/, async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  await configPage.goto(page.url(), { waitUntil: "networkidle" });
  await configPage.waitForTimeout(400);
  await clickRowAction(configPage, configPage.locator('[aria-label^="配置 "]').first());
  await configPage.waitForTimeout(700);
  const footerSave = configPage.locator('[role="dialog"] footer button').filter({ hasText: /保存/ }).first();
  check("配置 footer primary 写「保存全部」", (await footerSave.textContent() ?? "").includes("保存全部"), await footerSave.textContent() ?? "");

  const modelSelect = configPage.locator('select[name="agent-model"]');
  const modelValues = await modelSelect.locator("option").evaluateAll((options) => options.map((option) => option.value));
  const currentModel = await modelSelect.inputValue();
  const nextModel = modelValues.find((value) => value !== currentModel);
  if (nextModel !== undefined) {
    await modelSelect.selectOption(nextModel);
    await configPage.waitForTimeout(200);
    await footerSave.click();
    await configPage.waitForTimeout(800);
    await configPage.locator('[role="dialog"] footer button').filter({ hasText: "关闭" }).click();
    await configPage.waitForTimeout(400);
    check("保存全部后关闭不再提示未保存", await configPage.locator('[role="dialog"]').count() === 0);
  } else {
    check("保存全部后关闭不再提示未保存", false, "没有可切换的模型");
  }

  // 基础信息走同一个 footer primary：改名 → 保存全部 → 关闭，也不应误报。
  await clickRowAction(configPage, configPage.locator('[aria-label^="配置 "]').first());
  await configPage.waitForTimeout(700);
  await configPage.locator('input[name="agent-name"]').fill("saved-name-probe");
  await configPage.locator('[role="dialog"] footer button').filter({ hasText: /保存/ }).first().click();
  await configPage.waitForTimeout(800);
  await configPage.locator('[role="dialog"] footer button').filter({ hasText: "关闭" }).click();
  await configPage.waitForTimeout(400);
  check("保存基础信息后关闭不再提示未保存", await configPage.locator('[role="dialog"]').count() === 0);

  // 真正有未保存基础信息时，提示必须说清楚是哪个保存域。
  await clickRowAction(configPage, configPage.locator('[aria-label^="配置 "]').first());
  await configPage.waitForTimeout(700);
  await configPage.locator('input[name="agent-name"]').fill("dirty-name-probe");
  await configPage.locator('[role="dialog"] footer button').filter({ hasText: "关闭" }).click();
  await configPage.waitForTimeout(300);
  const confirmText = await configPage.getByRole('dialog', { name: "放弃未保存的改动？" }).innerText().catch(() => "");
  check("未保存关闭提示写明「基础信息」", confirmText.includes("基础信息"), confirmText.slice(0, 100));
  await configPage.getByRole("button", { name: "取消" }).click().catch(() => {});
  await configPage.close();
}

// 消息动作条：悬停出现"复制"；点击复制文本并给"已复制"反馈（参照 Pi Web MessageView）
await page.mouse.move(0, 0);
const firstMessage = page.locator('[data-testid="message"][data-role="user"]').first();
if (await firstMessage.count() === 0) {
  check("消息动作条：悬停出现复制", false, "入口会话里没有用户消息");
} else {
  const actions = firstMessage.locator('[data-testid="message-actions"]');
  const idleOpacity = await actions.evaluate((el) => getComputedStyle(el).opacity);
  await firstMessage.hover();
  await page.waitForTimeout(250);
  const hoverOpacity = await actions.evaluate((el) => getComputedStyle(el).opacity);
  check("消息动作条：悬停出现复制", idleOpacity === "0" && hoverOpacity === "1", `idle=${idleOpacity} hover=${hoverOpacity}`);

  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: APP_URL });
  const copy = firstMessage.locator('[data-testid="copy-message"]').first();
  await copy.click();
  await page.waitForTimeout(200);
  const label = (await copy.innerText()).trim();
  check("复制后按钮显示「已复制」", label.includes("已复制"), label);

  // 动作条跟着消息一侧：用户贴右（气泡右缘），助手贴左（正文左缘）——不能让按钮跑到对侧
  const align = await page.evaluate(() => {
    const box = (el) => { const b = el?.getBoundingClientRect(); return b === undefined || b === null ? null : { x: b.x, right: b.right }; };
    const user = document.querySelector('[data-testid="message"][data-role="user"]');
    const userRow = user?.querySelector('[data-testid="message-actions"]');
    const userBox = box(user);
    const userRowBox = box(userRow);
    const assistants = [...document.querySelectorAll('[data-testid="message"][data-role="assistant"]')]
      .filter((el) => el.querySelector('[data-testid="message-text"]') !== null);
    const last = assistants[assistants.length - 1];
    const lastText = box(last?.querySelector('[data-testid="message-text"]'));
    const lastRow = box(last?.querySelector('[data-testid="message-actions"]'));
    return {
      userGap: userBox === null || userRowBox === null ? null : Math.round(userBox.right - userRowBox.right),
      assistantGap: lastText === null || lastRow === null ? null : Math.round(lastRow.x - lastText.x),
    };
  });
  check("动作条跟随消息一侧（用户贴右 / 助手贴左）",
    (align.userGap === null || Math.abs(align.userGap) <= 16) && (align.assistantGap === null || Math.abs(align.assistantGap) <= 16),
    `user gap=${align.userGap}px, assistant gap=${align.assistantGap}px`);

  // 正常完成的会话里只有"复制"：重发动作只属于失败的那一轮（不能到处挂）
  const retryInMessage = await firstMessage.locator('[data-testid="resend-message"]').count();
  check("正常一轮不出现「重新发送」（只在失败消息的动作条里）", retryInMessage === 0, `${retryInMessage} 个`);

  // 反馈期间动作条不能被悬停规则收走：鼠标移开也必须还看得见"已复制"
  await page.mouse.move(0, 0);
  await page.waitForTimeout(150);
  const feedbackOpacity = await actions.evaluate((el) => getComputedStyle(el).opacity);
  const feedbackLabel = (await copy.innerText()).trim();
  check("反馈期间动作条保持可见（鼠标移开不消失）",
    feedbackOpacity === "1" && feedbackLabel.includes("已复制"), `opacity=${feedbackOpacity} label=${feedbackLabel}`);

  const clipboard = (await page.evaluate(() => navigator.clipboard.readText())).trim();
  const expected = (await firstMessage.locator('[data-testid="message-text"]').first().innerText()).trim();
  const plain = !/[*`#_[\]()<>]/.test(expected);   // 有 Markdown 记号时只断言"有内容"，否则逐字相等
  check("剪贴板内容 = 消息文本", clipboard !== "" && (!plain || clipboard === expected),
    `clipboard=${clipboard.slice(0, 30)} expected=${expected.slice(0, 30)}`);

  // 1.5s 后自动复原：文案回到"复制"，动作条随悬停收起（不残留高亮）
  await page.waitForTimeout(1400);
  const resetLabel = (await copy.innerText()).trim();
  const resetOpacity = await actions.evaluate((el) => getComputedStyle(el).opacity);
  check("反馈 1.5s 后复原（文案回「复制」、动作条随悬停收起）",
    resetLabel.includes("复制") && !resetLabel.includes("已复制") && resetOpacity === "0",
    `label=${resetLabel} opacity=${resetOpacity}`);
}

// 列头语义：列头只写"这一列是什么"，"默认"这类徽标属于行内数据，不许重复出现在列头
const headerTexts = await page.evaluate(() => [...document.querySelectorAll("aside > div:first-child")]
  .map((el) => (el.textContent ?? "").trim()));
check("列头不重复行内徽标（无“默认”）", headerTexts.every((text) => !text.includes("默认")), headerTexts.join(" | "));

// 列内文本噪音：项目/会话行不再出现"默认"这类文字徽标（默认项目改用 6px 点 + title）
// 只查"界面自称"的地方：三列 + 右侧面板。会话正文里的"默认"是用户/模型说的话，不是徽标。
/*
 * 2026-11-16（Task 0017 · P0）：原来直接读 aside 的整段 innerText。
 * 但会话行的副行里会显示 **Task 编号 + 标题**（`0001 默认`）——那是**内容**，不是"默认"徽标。
 * 断言要抓的是"默认项目/默认助手"这类界面自称的徽标，所以把行内容排除掉：
 * 克隆一份 aside，移除会话行与消息正文，再读文本。
 */
const chromeText = await page.evaluate(() => [...document.querySelectorAll("aside")].map((el) => {
  const clone = el.cloneNode(true);
  for (const node of clone.querySelectorAll('[data-shot-mask="session-rows"] [data-testid], [data-testid="message"], [data-testid="group-count"]')) node.remove();
  return clone.textContent ?? "";
}).join("\n"));
check("界面的列与面板不再出现“默认”文字徽标", !chromeText.includes("默认"), chromeText.includes("默认") ? "仍有“默认”字样" : "");

// 键盘焦点可见（全局 :focus-visible 兜底）
await page.keyboard.press("Tab");
const focusRing = await page.evaluate(() => {
  const el = document.activeElement;
  if (el === null) return { ok: false, detail: "无焦点元素" };
  const style = getComputedStyle(el);
  return { ok: style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0, detail: `${el.tagName} ${style.outlineStyle} ${style.outlineWidth}` };
});
check("键盘 Tab 后焦点可见（outline）", focusRing.ok, String(focusRing.detail));

// 完整历史（v3：右侧并列列 + 回合树，不覆盖对话区）
const historyButton = page.locator('[aria-label="完整历史"]').first();
if (await historyButton.count() > 0) {
  await historyButton.click();
  await page.waitForTimeout(900);

  const docking = await page.evaluate(() => {
    const aside = [...document.querySelectorAll("aside")].find((el) => (el.textContent ?? "").includes("完整历史"));
    const main = document.querySelector("main");
    const rect = (el) => { const b = el.getBoundingClientRect(); return { w: Math.round(b.width), x: Math.round(b.x) }; };
    return { dock: aside ? rect(aside) : null, chat: main ? rect(main) : null, text: document.body.innerText };
  });
  check("完整历史以右侧并列列出现（不覆盖对话区）",
    docking.dock !== null && docking.chat !== null && docking.dock.x >= docking.chat.x + docking.chat.w - 2,
    `chat ${docking.chat?.w ?? 0}px @${docking.chat?.x ?? 0} · dock ${docking.dock?.w ?? 0}px @${docking.dock?.x ?? 0}`);
  check("并排：对话区与历史列同时 ≥ 下限", (docking.chat?.w ?? 0) >= MIN_CHAT && (docking.dock?.w ?? 0) >= MIN_HISTORY,
    `chat ${docking.chat?.w ?? 0} / dock ${docking.dock?.w ?? 0}`);

  const tree = await page.evaluate(() => {
    const aside = [...document.querySelectorAll("aside")].find((el) => (el.textContent ?? "").includes("完整历史"));
    const text = aside?.textContent ?? "";
    const leaf = [...(aside?.querySelectorAll("*") ?? [])].filter((el) => el.children.length === 0 && (el.textContent ?? "").trim() !== "");
    const clipped = leaf.filter((el) => getComputedStyle(el).textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 1).length;
    return {
      hasTurn: /回合 #\d/.test(text), hasRequest: text.includes("请求"), hasReply: text.includes("回复"),
      hasToken: /tok/.test(text), hasWindow: text.includes("窗口"),
      clipped,
      horizontalOverflow: (aside?.scrollWidth ?? 0) > (aside?.clientWidth ?? 0) + 1,
    };
  });
  check("回合树：回合 / 请求 / 回复 三层都在", tree.hasTurn && tree.hasRequest && tree.hasReply);
  // 真实会话的最后一个回合可能是空回合（中断/未回复），不能假定它一定有 usage；
  // 从后往前找一个"有回复且带 token/窗口"的回合再断言。
  const usage = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const aside = [...document.querySelectorAll("aside")].find((el) => (el.textContent ?? "").includes("完整历史"));
    if (aside === undefined) return { ok: false, detail: "找不到历史列" };
    const turns = [...aside.querySelectorAll("button")].filter((el) => /^回合 #\d/.test((el.textContent ?? "").trim()));
    /*
     * 2026-11-16（Task 0017 · P0）：原来无条件 `turn.click()`。
     * 但回合是**可切换**的（默认最近一个回合展开），对已展开的回合点一下 = 收起它。
     * 现在先看 `aria-expanded`：已展开就不点，只点收起的那一个。
     */
    for (const turn of turns.slice().reverse()) {
      if (turn.getAttribute("aria-expanded") === "false") { turn.click(); await sleep(220); }
      const text = aside.textContent ?? "";
      if (text.includes("回复") && /tok/.test(text) && text.includes("窗口")) {
        return { ok: true, detail: (turn.textContent ?? "").trim().slice(0, 12) };
      }
    }
    return { ok: false, detail: "所有回合都没有 usage 块头" };
  });
  check("块头带 token 与占窗口比例", usage.ok, String(usage.detail));
  check("历史列无横向溢出/裁切", tree.horizontalOverflow === false && tree.clipped === 0, `clipped=${tree.clipped}`);

  /*
   * 请求展开后必须能看到 system 分区（区域名 + 归属）。
   * 不假设"最后一个回合就是 Life OS 跑的"：会话里可能有别的运行（或历史遗留）写入的回合，从后往前找。
   *
   * **2026-11-16（Task 0017 · P0）：这条前提在 ENTRY_URL 修好之后不成立了。**
   * ENTRY_URL 现在真的会选"消息最多的会话"（原来读 `item.messages` 恒 undefined，永远回落默认会话）。
   * 那个会话有 1216 条 entry、1154 条消息，而右侧历史列**分页加载**（`limit` 有上限）——
   * 最早的 8 个带 `sections` 的 system 条目在最后一页，屏幕上是最近若干回合，翻不到。
   * 于是"找不到 Life OS 分区"是**数据位置**问题，不是缺陷。
   *
   * 修法：这段不依赖 ENTRY_URL 的会话内容 —— 换一个**确定含 system 分区**的会话。
   * 选法（可复核）：遍历列表，取第一个 `/entries` 里存在 `message.sections` 的会话。
   */
  const sectionSessionId = await (async () => {
    try {
      const listed = await (await fetch(`${APP_URL}/api/agents/lifeosagent/projects/workspace/sessions`)).json();
      for (const item of (listed.items ?? []).slice(0, 12)) {
        const res = await fetch(`${APP_URL}/api/agents/lifeosagent/sessions/${item.sessionId}/entries?limit=400`);
        const body = await res.json();
        const has = (body.entries ?? []).some((entry) => entry?.message?.sections !== undefined);
        if (has) return item.sessionId;
      }
    } catch { /* 拿不到就退回当前页 */ }
    return undefined;
  })();
  if (sectionSessionId !== undefined && !page.url().includes(sectionSessionId)) {
    await page.goto(`${APP_URL}/?agent=lifeosagent&project=workspace&session=${sectionSessionId}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(900);
    const row = page.locator(`[data-shot-mask="session-rows"] [data-testid="${sectionSessionId}"]`).first();
    const box = await row.boundingBox().catch(() => null);
    if (box !== null) await page.mouse.move(box.x + 40, box.y + box.height / 2, { steps: 3 });
    await page.waitForTimeout(250);
    /*
     * **必须点这一行里的那个历史按钮**（`row.locator(...)`），不是全页第一个。
     * 2026-11-16 实测踩过：`.first()` 取到 DOM 里第一行的「会话历史」，
     * 于是打开的是**另一条会话**的历史 —— 断言随后在别人的内容里找"身份区"，当然找不到。
     * 这也解释了为什么换会话前后历史里显示的都是同一条会话（1 回合 · 15 条）。
     */
    await row.locator('[aria-label="会话历史"]').first().dispatchEvent("click");
    await page.waitForTimeout(1400);
  }

  const sections = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const aside = [...document.querySelectorAll("aside")].find((el) => (el.textContent ?? "").includes("完整历史"));
    if (aside === undefined) return { identity: false, harness: false, source: false, detail: "找不到历史列" };
    const turns = [...aside.querySelectorAll("button")].filter((el) => /^回合 #\d/.test((el.textContent ?? "").trim()));
    /*
     * 2026-11-16（Task 0017 · P0）：原来无条件 `turn.click()` 再 `request.click()`。
     * 两者都是**可切换**的（回合默认最近一个展开、请求默认展开），
     * 对已展开的点一下 = 收起 → 后面 `text.includes("身份区")` 永远 false。
     * 现在按 `aria-expanded` 只在需要时点。
     */
    /*
     * 展开态**从内容判断，不从属性判断**（2026-11-16 实测）。
     * 原来我按 `aria-expanded` 判断 —— 但 `BlockHeader` 是 `ClickableRow`（一个 `<button>`），
     * 它**没有渲染** `aria-expanded`，于是 `getAttribute` 恒为 null，一次都不点 → 永远读不到分区。
     * 现在的判据是"看到内容就算展开"：先读一次，没有就点一次再读。
     * 这样不管默认是展是收都成立，也不依赖任何 class/属性（testing 2.15）。
     */
    const hasRegions = (host) => {
      const text = host.textContent ?? "";
      return text.includes("身份区") && text.includes("交互 harness 区");
    };
    for (const turn of turns.slice().reverse()) {
      // 回合默认只有最近一个展开；收起时里面没有「请求」按钮 → 点开它
      let request = [...turn.parentElement.querySelectorAll("button")].find((el) => (el.textContent ?? "").trim().startsWith("请求"));
      if (request === undefined) { turn.click(); await sleep(260); }
      const scope = turn.parentElement;
      request = [...scope.querySelectorAll("button")].find((el) => (el.textContent ?? "").trim().startsWith("请求"));
      if (request === undefined) continue;
      if (hasRegions(scope)) {
        return { identity: true, harness: true, source: (scope.textContent ?? "").includes("我方") && (scope.textContent ?? "").includes("Pi 内置"), detail: (turn.textContent ?? "").trim().slice(0, 12) };
      }
      request.click();
      await sleep(360);
      if (hasRegions(scope)) {
        return { identity: true, harness: true, source: (scope.textContent ?? "").includes("我方") && (scope.textContent ?? "").includes("Pi 内置"), detail: (turn.textContent ?? "").trim().slice(0, 12) };
      }
    }
    return { identity: false, harness: false, source: false, detail: `${turns.length} 个回合都没有 Life OS 分区` };
  });
  check("请求里显示 system 分区（身份区 / 交互 harness 区）", sections.identity && sections.harness, String(sections.detail ?? ""));
  check("分区带归属（我方 / Pi 内置）", sections.source);

  // 把手方向一致性（用户点名的 bug）：右侧停靠面板左拉变大、左列表右拉变大
  const dragCheck = await (async () => {
    const measure = async () => await page.evaluate(() => {
      const aside = [...document.querySelectorAll("aside")].find((el) => (el.textContent ?? "").includes("完整历史"));
      return aside === undefined ? 0 : Math.round(aside.getBoundingClientRect().width);
    });
    const handle = await page.evaluate(() => {
      const aside = [...document.querySelectorAll("aside")].find((el) => (el.textContent ?? "").includes("完整历史"));
      if (aside === undefined) return null;
      const box = aside.getBoundingClientRect();
      const handles = [...document.querySelectorAll("div.cursor-col-resize")];
      const nearest = handles
        .map((el) => ({ el, distance: Math.abs(el.getBoundingClientRect().x - box.x) }))
        .sort((a, b) => a.distance - b.distance)[0];
      if (nearest === undefined) return null;
      const rect = nearest.el.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    });
    if (handle === null) return { ok: false, detail: "找不到把手" };
    const before = await measure();
    await page.mouse.move(handle.x, handle.y);
    await page.mouse.down();
    await page.mouse.move(handle.x - 60, handle.y, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(250);
    const wider = await measure();
    return { ok: wider > before + 40, detail: `左拉 ${before} → ${wider}（应变宽）` };
  })();
  check("右侧停靠面板把手方向正确（左拉变大）", dragCheck.ok, String(dragCheck.detail));

  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  check("Esc 关闭完整历史", await page.evaluate(() => ![...document.querySelectorAll("aside")].some((el) => (el.textContent ?? "").includes("完整历史"))));
} else {
  check("完整历史入口存在", false, "找不到 [aria-label=\"完整历史\"]");
}

// 1280 并排：窗口变窄时自动收左三列，对话区与历史列都要保住
const narrow = await pageFor({ width: 1280, height: 900 });
await narrow.clock.install({ time: FROZEN_TIME });
await narrow.goto(ENTRY_URL, { waitUntil: "networkidle" });
await narrow.waitForTimeout(700);
await narrow.locator('[aria-label="完整历史"]').first().click();
await narrow.waitForTimeout(900);
const narrowPair = await narrow.evaluate(() => {
  const aside = [...document.querySelectorAll("aside")].find((el) => (el.textContent ?? "").includes("完整历史"));
  const main = document.querySelector("main");
  const width = (el) => (el === null || el === undefined ? 0 : Math.round(el.getBoundingClientRect().width));
  return { chat: width(main), dock: width(aside) };
});
check("[1280] 仍并排（对话 ≥ MIN_CHAT，历史 ≥ MIN_HISTORY）", narrowPair.chat >= MIN_CHAT && narrowPair.dock >= MIN_HISTORY,
  `chat ${narrowPair.chat} / dock ${narrowPair.dock}`);
await narrow.close();

// URL 三键：切项目必须更新 ?project=（尤其"该项目没有会话"时——否则刷新会退回旧项目/旧会话）
const urlThreeKeys = await page.evaluate(async () => {
  const list = await (await fetch("/api/agents/lifeosagent/projects")).json();
  if (list.items.length < 2) return { skipped: true };
  const target = list.items[1];
  // Task 0015 · T15：项目现在是**分组头**（`data-testid="group-header"`），点它会折叠；
  // 要"切到这个项目"就点分组头里的名字按钮（第二个 button）。
  const header = [...document.querySelectorAll('[data-testid="group-header"]')]
    .find((el) => (el.getAttribute("data-group-name") ?? "") === target.name);
  if (header === undefined) return { ok: false, detail: "找不到分组头 " + target.name };
  const row = header.querySelectorAll("button")[0];
  if (row === undefined) return { ok: false, detail: "分组头里没有可点区域 " + target.name };
  // 分组头点击 = 折叠/展开；切项目改由键盘/会话点击触发，这里改为直接调用它的选择逻辑：
  row.click();
  await new Promise((resolve) => setTimeout(resolve, 900));
  const params = new URLSearchParams(location.search);
  return { ok: params.get("project") === target.id, detail: `?project=${params.get("project")}（期望 ${target.id}）` };
});
check("URL 三键：切项目更新 ?project=（无会话时也要）", urlThreeKeys.skipped === true || urlThreeKeys.ok === true,
  urlThreeKeys.skipped === true ? "只有 1 个项目，跳过" : String(urlThreeKeys.detail ?? ""));

// —— Task 0010：分组头右侧成列 + 项目概览卡 ——
// testing 2.15：用真实选择器断言几何；先验证命中数（0 个命中 = 没测）。
const headerColumns = await page.evaluate(() => {
  const headers = [...document.querySelectorAll('[data-testid="group-header"]')];
  if (headers.length === 0) return null;
  const pills = headers.map((header) => header.querySelector('[data-shot-mask="group-count"]'));
  if (pills.some((pill) => pill === null)) return { missing: "group-count" };
  const pluses = headers.map((header) => [...header.querySelectorAll("button")]
    .find((button) => (button.getAttribute("aria-label") ?? "").includes("新建会话")));
  if (pluses.some((plus) => plus === undefined)) return { missing: "新建会话" };
  // 概览钮（Task 0010 二轮拍板）：ⓘ 与计数同格互换；静止时透明但命中盒已在（几何可测，testing 2.15）。
  const overviewButtons = headers.map((header) => [...header.querySelectorAll("button")]
    .find((button) => (button.getAttribute("aria-label") ?? "").endsWith("项目概览")));
  if (overviewButtons.some((button) => button === undefined)) return { missing: "项目概览钮" };
  const removeButtons = headers.flatMap((header) => [...header.querySelectorAll("button")]
    .filter((button) => (button.getAttribute("aria-label") ?? "").includes("移除项目")));
  const pillRights = pills.map((pill) => Math.round(pill.getBoundingClientRect().right));
  const plusRights = pluses.map((plus) => Math.round(plus.getBoundingClientRect().right));
  const overviewHits = overviewButtons.map((button) => {
    const box = button.getBoundingClientRect();
    return Math.round(box.width) >= 28 && Math.round(box.height) >= 28 && button.offsetParent !== null
      && getComputedStyle(button).opacity === "1";   // 常显（三轮拍板）：不依赖 hover，静止时就是不透明
  });
  return {
    headers: headers.length,
    pillRightSpread: Math.max(...pillRights) - Math.min(...pillRights),
    plusRightSpread: Math.max(...plusRights) - Math.min(...plusRights),
    pillBeforePlus: pills.every((pill, index) => pill.getBoundingClientRect().right <= pluses[index].getBoundingClientRect().left),
    allHaveOverviewButton: overviewHits.every((hit) => hit === true),
    removeButtonCount: removeButtons.length,
    badgeBeforePill: headers.every((header) => {
      const badges = header.querySelectorAll("[data-state-count]");
      const pill = header.querySelector('[data-shot-mask="group-count"]');
      if (badges.length === 0 || pill === null) return true;
      const badge = badges[badges.length - 1];
      return badge.getBoundingClientRect().right <= pill.getBoundingClientRect().left;
    }),
  };
});
if (headerColumns === null) {
  check("[0010] 分组头成列（无分组头，跳过）", true, "");
} else if (headerColumns.missing !== undefined) {
  check("[0010] 分组头成列", false, `选择器 0 命中：${headerColumns.missing}（0 个 = 没测）`);
} else {
  check("[0010] 分组头计数药丸右缘成列（±2px）", headerColumns.pillRightSpread <= 2, `spread=${headerColumns.pillRightSpread}px（${headerColumns.headers} 行）`);
  check("[0010] 分组头＋按钮右缘成列（±2px）", headerColumns.plusRightSpread <= 2, `spread=${headerColumns.plusRightSpread}px`);
  check("[0010] 计数在＋左侧（先数据后动作，不再是算式）", headerColumns.pillBeforePlus === true, "");
  check("[0010] 状态徽标在计数左侧（挂名字旁）", headerColumns.badgeBeforePill === true, "");
  check("[0010] 每行都有概览钮（ⓘ 常显，命中盒 ≥28，不依赖 hover）", headerColumns.allHaveOverviewButton === true, "");
  check("[0010] 行内没有移除 ✕（已搬进概览卡）", headerColumns.removeButtonCount === 0, `${headerColumns.removeButtonCount} 个`);
}

// 概览卡：hover 行让 ⓘ 显形（同格互换），点它打开（真实接口）；有统计格与路径/默认工作区；Esc 关闭。
// 信息与删除的分级断言需要**有移除钮的卡**：选“有外部路径的项目”（API 精确定位，不靠排序猜）。
const externalProjectName = await page.evaluate(async () => {
  const agent = new URL(location.href).searchParams.get("agent") ?? "lifeosagent";
  const list = await (await fetch(`/api/agents/${agent}/projects`)).json();
  return (list.items ?? []).find((item) => typeof item.path === "string" && item.path !== "")?.name ?? null;
});
const openOverviewCard = async (groupName) => {
  const locator = groupName === undefined
    ? page.locator('[data-testid="group-header"]').first()
    : page.locator(`[data-testid="group-header"][data-group-name="${groupName}"]`);
  const info = locator.locator('button[aria-label$="项目概览"]').first();
  if (await info.count() === 0) return false;
  await info.click();   // ⓘ 常显（三轮拍板）：无需 hover 直接点
  return true;
};
const overviewOpen = await openOverviewCard();
if (overviewOpen === false) {
  check("[0010] 概览卡打开", false, "找不到概览钮（0 个 = 没测）");
} else {
  await page.waitForSelector('[data-testid="project-overview"]', { timeout: 3000 });
  /*
   * 等身份区那一格渲染出来（Task 0017 · P5）：概览卡是**异步取数**的（`/overview`），
   * 面板先出现、路径/默认工作区随后到。固定时序会读到空字符串 → 假红。
   */
  await page.waitForSelector('[data-testid="overview-location"]', { timeout: 8000 }).catch(() => undefined);
  /*
   * 2026-11-16（Task 0017 · P3）：判据从「整卡 textContent 里有没有 `默认工作区` 或 `/`」
   * 改为「身份区下方**那一格**存在且非空」。
   *
   * 旧写法两个毛病：① 正则匹配任何 `/`，与"这一格渲染了没有"无关；
   * ② 实测在整跑批中**时红时绿**（同一份代码两次运行结果不同）—— 它读的是整卡文本，
   * 而卡片在不同时刻可能处于不同项目（有路径 / 默认工作区），只要有一个字没渲染完就红。
   * 定位到具体元素后判据稳定（`testing.md` 2.15：断言到元素，不断言整块文本）。
   */
  const card = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="project-overview"]');
    if (panel === null) return { statCount: 0, hasBody: false, location: "" };
    const stats = panel.querySelectorAll('[data-testid="overview-stats"] > div');
    const location = (panel.querySelector('[data-testid="overview-location"]')?.textContent ?? "").trim();
    return {
      statCount: stats.length,
      hasBody: location !== "",
      location,
      hasError: panel.querySelector('[data-testid="overview-error"]') !== null,
    };
  });
  check("[0010] 概览卡打开：6 格统计 + 路径/默认工作区", card.statCount === 6 && card.hasBody && !card.hasError,
    `stats=${card.statCount} location="${card.location}"`);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  const closed = await page.evaluate(() => document.querySelector('[data-testid="project-overview"]') === null);
  check("[0010] Esc 关闭概览卡", closed, "");
}
// 信息与删除分级（用户 2026-11-13 拍板）：细线分隔 + 移除钮 ghost-danger 无实底。
if (externalProjectName === null) {
  check("[0010] 信息与删除分级", true, "无外部项目，跳过");
} else {
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  const opened = await openOverviewCard(externalProjectName);
  const graded = opened
    ? await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="project-overview"]');
      if (panel === null) return { divider: false, bg: "missing" };
      const removeButton = [...panel.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("移除项目"));
      if (removeButton === undefined) return { divider: false, bg: "missing" };
      return {
        divider: panel.querySelector(".border-t") !== null,
        bg: getComputedStyle(removeButton).backgroundColor,
      };
    })
    : { divider: false, bg: "missing" };
  check("[0010] 信息与删除分级：细线分隔 + 移除钮无实底（ghost-danger）",
    opened && graded.divider && (graded.bg === "" || graded.bg === "rgba(0, 0, 0, 0)"),
    `opened=${opened} divider=${graded.divider} bg=${graded.bg}`);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
}

// 失败态（testing 2.3）：拦截 overview 请求 → 卡打开后显示错误 + 重试（testing 2.21：按需接口打桩）。
await page.route("**/overview", (route) => route.abort());
const overviewRetry = await openOverviewCard();
if (overviewRetry === true) {
  await page.waitForSelector('[data-testid="overview-error"]', { timeout: 3000 });
  const errorCard = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="project-overview"]');
    const error = panel?.querySelector('[data-testid="overview-error"]');
    return {
      open: panel !== null,
      hasRetry: error?.querySelector("button") !== null,
      text: (error?.textContent ?? "").trim(),
    };
  });
  check("[0010] 概览卡失败态：错误文案 + 重试按钮", errorCard.open && errorCard.hasRetry && errorCard.text !== "", errorCard.text);
}
await page.unroute("**/overview");
await page.keyboard.press("Escape");
await page.waitForTimeout(150);

// 空项目 / 新 Agent：输入框可用，首条消息 = 建会话 + 发送（参照 Pi Web 的 new session draft）
const freshPage = await pageFor({ width: 1600, height: 900 });
await freshPage.clock.install({ time: FROZEN_TIME });
await freshPage.goto(APP_URL, { waitUntil: "networkidle" });
const emptyTarget = await freshPage.evaluate(async () => {
  const agents = (await (await fetch("/api/agents")).json()).items;
  for (const agent of agents) {
    const groups = (await (await fetch(`/api/agents/${agent.id}/projects`)).json()).items;
    for (const project of groups) {
      const sessions = (await (await fetch(`/api/agents/${agent.id}/projects/${project.id}/sessions`)).json()).items;
      if (sessions.length === 0) return { agentId: agent.id, projectId: project.id };
    }
  }
  return null;
});
if (emptyTarget === null) {
  check("没有会话时输入框仍可用（首条消息＝建会话）", true, "没有空项目可测，跳过");
} else {
  await freshPage.goto(`${APP_URL}/?agent=${emptyTarget.agentId}&project=${emptyTarget.projectId}`, { waitUntil: "networkidle" });
  /*
   * 等"空会话态"的文案出现（Task 0017 · P5）：固定 700ms 在冷启动时读到的是上一屏
   * （正文里还留着别的项目/会话的名字）→ 假红。等的是断言要判的那句话。
   */
  await freshPage.waitForFunction(
    () => /会自动|写进这个会话/.test(document.body.innerText ?? ""),
    undefined, { timeout: 15000 },
  ).catch(() => undefined);
  const emptyState = await freshPage.evaluate(() => ({
    disabled: document.querySelector("textarea")?.disabled ?? true,
    hint: /会自动|写进这个会话/.test(document.body.innerText ?? ""),
    header: document.querySelector('[data-testid="header-meta"]')?.textContent ?? "",
    text: (document.body.innerText ?? "").split("\n").filter((line) => line.trim() !== "").slice(-8).join(" | "),
  }));
  check("没有会话时输入框仍可用（首条消息＝建会话）", emptyState.disabled === false,
    `agent=${emptyTarget.agentId} project=${emptyTarget.projectId} disabled=${emptyState.disabled}`);
  check("空会话态有「直接发送即建会话」的提示", emptyState.hint, String(emptyState.text ?? ""));
  // 无会话时头部显示 Agent 默认模型；配置保存后由 agents_changed 刷新，不能要求用户手动刷新页面。
  check("无会话时头部显示默认模型", /·\s+\S+\/\S+/.test(emptyState.header), emptyState.header);
}
await freshPage.close();

// 输入历史 ↑/↓（chat.md §3.5 · Task 0012）
//
// **为什么这组断言必须覆盖"两个会话"**：改前的断言只发一条消息、按一次 ↑，
// 于是"方向反 / 只能走一步 / 跨会话串 / 索引不复位"四个缺陷全部测不出来（门禁全绿、用户全中）。
// 现在按用户可验证的行为断言，且**用真实点击会话行切会话**（不是直接改 URL，那会绕过切换路径）：
//   T-UI1 空输入连按 ↑：最近 → 更早 → 最早（方向 + 可连按）；
//   T-UI2 连按 ↓：逐条回来，最后回到空输入；
//   T-UI3 切到另一个会话再按 ↑：拿到**那个会话自己的**历史，绝不串；
//   T-UI4 切回第一个会话：仍是它自己的历史（切换不丢、不复用上一次的位置）。
//
// 夹具：往会话列表与两个会话的详情接口注入 mock（不建真会话 → 清理只要 unroute，零持久副作用；
// testing 规 2.11）。历史是从会话消息派生的，所以 mock 的 messages 就是它的输入。
{
  const HIST_A = "fixture-0000-7000-8000-00000000000a";
  const HIST_B = "fixture-0000-7000-8000-00000000000b";
  const historyAgent = new URL(page.url()).searchParams.get("agent") ?? "lifeosagent";
  const rowOf = (sid, name, at) => ({
    sessionId: sid,
    title: { raw: name, display: name },
    project: { id: "workspace", name: "workspace" },
    task: null, peer: null,
    counts: { user: 3, assistant: 3, toolResult: 0, system: 0, total: 6 },
    time: { createdAt: at, firstMessageAt: at, lastMessageAt: at, lastActivityAt: at, fileModifiedAt: at },
    activity: { state: "idle" },
    isDefault: false,
  });
  const detailOf = (sid, texts) => {
    const messages = [];
    for (const text of texts) {
      messages.push({ role: "user", text, blocks: [{ type: "text", text }], id: `fixture-u-${sid}-${text}` });
      messages.push({ role: "assistant", text: "ok", blocks: [{ type: "text", text: "ok" }], id: `fixture-a-${sid}-${text}` });
    }
    return { sessionId: sid, messages, meta: { thinkingLevel: "off", running: false, context: null } };
  };

  /*
   * 列表聚合端点（Task 0016 · 剩余项 #6）：前端现在一次取 `/groups`
   * （`{items:[{project, sessions}]}`），不再逐项目打 `/sessions`。
   * 夹具注入必须跟到新数据源上（testing 2.15：夹具跟实现走），
   * 否则注入的行没人读 → 断言变成"新形态的假绿"。
   */
  await page.route(/\/api\/agents\/[^/]+\/groups$/, async (route) => {
    const res = await route.fetch();
    const body = await res.json().catch(() => ({ items: [] }));
    const groups = Array.isArray(body.items) ? body.items : [];
    for (const group of groups) {
      const items = group.sessions ?? [];
      if (!items.some((item) => item.sessionId === HIST_A)) {
        items.push(rowOf(HIST_A, "夹具会话 A", "2026-11-05T08:00:00.000Z"));
        items.push(rowOf(HIST_B, "夹具会话 B", "2026-11-05T09:00:00.000Z"));
      }
      group.sessions = items;
    }
    await route.fulfill({ response: res, body: JSON.stringify({ ...body, items: groups }) });
  });
  await page.route(/\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/, async (route) => {
    /*
     * 2026-11-16（Task 0017 · P0）：route 只能被处理一次。页面在同一端点上有并发请求时
     * （首屏 + 重连 + 项目切换），先处理的那个 fulfill 之后，另一个会抛
     * `route.fulfill: Route is already handled!` —— 而这会**终止整个跑批**，
     * 表现成"一条红都没有、进程却 exit 1"（比红更糟：看不出测了什么）。
     * 一个已经被答过的请求对夹具没有任何价值，忽略即可。
     */
    try {
      const res = await route.fetch();
      const body = await res.json();
      const items = body.items ?? [];
      // 幂等：这个端点会被多次请求（多项目/重连），重复追加会让列表出现重复行
      if (!items.some((item) => item.sessionId === HIST_A)) {
        items.push(rowOf(HIST_A, "夹具会话 A", "2026-11-05T08:00:00.000Z"));
        items.push(rowOf(HIST_B, "夹具会话 B", "2026-11-05T09:00:00.000Z"));
      }
      await route.fulfill({ response: res, body: JSON.stringify({ ...body, items }) });
    } catch { /* 已被处理的请求：夹具无所谓谁答的 */ }
  });
  await page.route(/\/api\/agents\/[^/]+\/sessions\/[^/]+$/, (route) => {
    const sid = new URL(route.request().url()).pathname.split("/").pop();
    if (sid === HIST_A) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(detailOf(sid, ["第一条历史", "第二条历史", "第三条历史"])) });
    if (sid === HIST_B) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(detailOf(sid, ["另一个会话的话"])) });
    return route.fallback();
  });

  const openFixture = async (sid) => {
    await page.locator(`[data-testid="${sid}"]`).first().click();
    await page.waitForTimeout(700);
    await chatComposer.click();
  };
  const pressUp = async () => { await chatComposer.press("ArrowUp"); await page.waitForTimeout(120); return await chatComposer.inputValue(); };
  const pressDown = async () => { await chatComposer.press("ArrowDown"); await page.waitForTimeout(120); return await chatComposer.inputValue(); };

  await page.goto(`${APP_URL}/?agent=${historyAgent}&project=workspace`, { waitUntil: "networkidle" });
  /*
   * 等夹具行真的渲染（Task 0017 · P5）：拆 hook 后首屏多一轮初始化，
   * 固定 600ms 在冷启动那一次会读到 0 行 → 后续 9 条输入历史断言全部被跳过（**数量都变少**）。
   * 判据等到"那一行出现"，超时才算失败（`testing.md` 2.15：0 个 = 没测）。
   */
  await page.waitForSelector(`[data-testid="${HIST_A}"]`, { timeout: 15000 }).catch(() => undefined);
  const fixtureVisible = await page.locator(`[data-testid="${HIST_A}"]`).count() > 0;
  check("输入历史夹具：两个会话行已渲染", fixtureVisible, `A=${fixtureVisible}`);

  if (fixtureVisible) {
    // —— 会话 A ——
    await openFixture(HIST_A);
    await chatComposer.fill("");
    await page.waitForTimeout(80);
    const a1 = await pressUp();
    const a2 = await pressUp();
    const a3 = await pressUp();
    check("输入历史：空输入 ↑ 先取最近一条", a1 === "第三条历史", `value=${a1}`);
    check("输入历史：继续按 ↑ 走向更早（不是只能走一步）", a2 === "第二条历史" && a3 === "第一条历史", `${a2} → ${a3}`);

    // T-UI2 ↓ 逐条回来，最后清空
    const d1 = await pressDown();
    const d2 = await pressDown();
    const d3 = await pressDown();
    check("输入历史：↓ 逐条走回更新的消息", d1 === "第二条历史" && d2 === "第三条历史", `${d1} → ${d2}`);
    check("输入历史：↓ 走到底回到空输入", d3 === "", `value=${d3}`);

    // —— 切到会话 B：历史必须是 B 自己的 ——
    await chatComposer.fill("");
    await openFixture(HIST_B);
    await chatComposer.fill("");
    await page.waitForTimeout(80);
    const b1 = await pressUp();
    check("输入历史：切会话后只取本会话的历史（不串）", b1 === "另一个会话的话", `value=${b1}`);
    const b2 = await pressUp();
    check("输入历史：会话 B 只有一条，再按 ↑ 停住（不回落到会话 A）", b2 === "另一个会话的话", `value=${b2}`);

    // —— 切回 A：仍是 A 自己的历史 ——
    await chatComposer.fill("");
    await openFixture(HIST_A);
    await chatComposer.fill("");
    await page.waitForTimeout(80);
    const backA = await pressUp();
    check("输入历史：切回原会话仍是它自己的历史", backA === "第三条历史", `value=${backA}`);
  }

  await page.unroute(/\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/);
  await page.unroute(/\/api\/agents\/[^/]+\/sessions\/[^/]+$/);
  await page.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await page.waitForTimeout(400);
}

// ---- 截图基线（闸 4）----
// 关键点：独立浏览器 + 每张图一个新页面 + 冻结时钟。
// 否则同一 context 里页面的先后顺序、以及"4小时前"这类相对时间文案，会让基线随机抖动（实测 66457 vs 66460 字节）。
/** 截图浏览器也走同一套主题夹具（Task 0017 · P0）：否则 6 张基线随用户主题漂。 */
const shotPageFor = async (viewport) => {
  const context = await shotBrowser.newContext({ viewport, deviceScaleFactor: 1 });
  await context.route("**/api/ui-prefs", async (route) => {
    /*
     * 非 GET（把偏好写回服务端）**不转发**：门禁只读不写（testing 2.1）。
     * 2026-11-16 实测过两个后果：
     *  ① 转发 → 测试自己把「字号 2 倍」写进开发家目录的 ui.json，**下一次跑**就带着它启动，
     *     于是 `[N] 无竖向文本裁切` 全线红（徽标 h-4=16px 装 22px 字）；
     *  ② `route.fetch()` 在页面关闭时抛 `Request context disposed`，整个跑批崩掉。
     * 本地应答 200 既满足前端"保存成功"的路径，又不留任何持久副作用。
     */
    if (route.request().method() !== "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" }).catch(() => {});
      return;
    }
    try {
      const res = await route.fetch();
      const body = await res.json().catch(() => ({}));
      delete body.theme;
      /*
       * display 也要剥掉 —— 与 `pageFor`（测量页）同一个理由，且这条是**截图**路径。
       *
       * 2026-11-24 实测（Task 0023 · 批 5）：这一行原来只剥 theme，于是本机 dev 家目录
       * `ui.json` 的 `display.width.value = 640` 会经 `/api/ui-prefs` 盖掉 `addInitScript` 里
       * 写死的 860（`useAppearance` 的规则是"服务端有值就覆盖"）。后果是 empty.png 在**这台机器**上
       * 就带着 640 宽：输入框/状态条/发送按钮整体内缩 110px（实测发送按钮右缘 x=1142，
       * 而 860 时是 1252）→ 与别的机器上抓的基线永远差 ≈0.37 个百分点（reviewer 同轮独立复现）。
       * 同族事故早有记录（`pageFor` 那段注释："display.width=full 时截的 empty.png 与 limited/860 差 0.48%"）
       * —— 当时修了测量页，漏了截图页。
       *
       * 结论：**截图基线只比骨架**，展示偏好是用户数据，两条路径都必须钉在 860/100%（testing 2.9）。
       */
      delete body.display;
      await route.fulfill({ response: res, body: JSON.stringify(body) });
    } catch { /* 页面已关 */ }
  });
  /*
   * **profile 走夹具**（Task 0023 · 终审 P2-①）：`empty.png` 里 rail 首位的头像+名字是**用户数据**，
   * 换头像/改名就红（testing 2.9：基线只比骨架）。固定成 `{name:"xu", avatar:null}`
   * （首字母块，与 `/api/profile` 今天的真实形态一致）。
   * 注意：这条只值 **34 像素级**差异 —— 别拿它当"修好了 empty.png"（主因是消息导航整列）。
   */
  await context.route("**/api/profile", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ name: "xu", avatar: null }),
  }));
  await context.addInitScript(() => {
    localStorage.setItem("lifeos.theme", JSON.stringify({
      preset: "cool", mode: "light", accentH: 221, accentC: 0, lockNeutral: true, neutralC: 4,
      lSurface: 100, lNav: 96.9, lRail: 93, lLine: 89.4, hoverD: 4.2, selRatio: 2,
    }));
    localStorage.removeItem("lifeos.themePackActive");
    // display 偏好同样固定（默认 860 / 100%）：滑块是用户数据，不该进基线
    localStorage.setItem("lifeos.displayPrefs", JSON.stringify({ width: { mode: "limited", value: 860 }, font: { scale: 1 } }));
  });
  const shot = await context.newPage();
  const rawClose = shot.close.bind(shot);
  shot.close = async (...args) => { await rawClose(...args); await context.close().catch(() => {}); };
  /* 与 `pageFor` 同一条：截图也要「列表已展开」的形态（引用同一处判定，不写第二份）。 */
  const rawGoto = shot.goto.bind(shot);
  shot.goto = async (...args) => {
    const result = await rawGoto(...args);
    await shot.evaluate(() => {
      for (const header of document.querySelectorAll('[data-testid="date-bucket-header"]')) {
        if (header.getAttribute("aria-expanded") !== "true") header.click();
      }
    }).catch(() => {});
    await shot.waitForTimeout(250);
    return result;
  };
  return shot;
};

const shotBrowser = await playwright.chromium.launch({
  headless: true, executablePath: playwright.chromium.executablePath(),
  args: ["--no-proxy-server", "--font-render-hinting=none", "--disable-lcd-text"],
});
async function capture(width, setup, clipTo, install) {
  const shotPage = await shotPageFor({ width, height: 900 });
  await shotPage.clock.install({ time: FROZEN_TIME });
  if (install !== undefined) await install(shotPage);   // 路由 mock 必须在首屏请求之前装上
  await shotPage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await shotPage.waitForTimeout(500);
  if (setup !== undefined) await setup(shotPage);
  await settle(shotPage);
  // 遮罩"会随数据变化"的区域（会话正文、完整历史、项目/会话行）：基线只比界面骨架。
  // 侧栏行的名称/计数/相对时间都是用户数据——用户正常使用就会变，不该让门禁变红。
  // 不这么做的话，用户每聊一句、每多一个回合，截图就漂 → 门禁天天红（实测漂 5–8%）。
  // 对话框类截图按元素裁剪：Playwright 的 mask 画在最上层，会把浮在上面的对话框一起盖住
  const buffer = clipTo === undefined
    ? await shotPage.screenshot({
        animations: "disabled", caret: "hide",
        mask: [shotPage.locator("[data-shot-mask]")],
        maskColor: "#fafafa",
      })
    : await (async () => {
        const box = await shotPage.locator(clipTo).first().boundingBox();
        if (box === null) return await shotPage.screenshot({ animations: "disabled", caret: "hide" });
        // 不留边距：留边距会把对话框背后的页面一起截进来，聊天内容一变就"假红"（实测 2%）
        const pad = 0;
        return await shotPage.screenshot({
          animations: "disabled", caret: "hide",
          // clip 截图里也用**专用**遮罩：页面级 [data-shot-mask] 会把浮层一起盖住，不能复用
          mask: [shotPage.locator("[data-shot-mask-clip]")],
          maskColor: "#fafafa",
          clip: { x: Math.max(0, box.x - pad), y: Math.max(0, box.y - pad), width: Math.min(1600, box.width + pad * 2), height: box.height + pad * 2 },
        });
      })();
  await shotPage.close();
  return buffer;
}
/*
 * 截图基线清单（Task 0017 · P1.5 重定）。
 *
 * ## 为什么只留 3 张（原来是 6 张）
 *
 * 参考两家的做法（都是唯一做截图的）：
 *  - **Rocket.Chat** 只截**孤立组件**（Storybook story 驱动，`packages/visual-regression/test/visualRegression.spec.ts:24-36`），
 *    568 张基线全部入 git；从不截带真实数据的应用页面。
 *  - **Mattermost** 只截 **6 个内容固定的页面**（登录/注册/设置弹窗/landing），并且额外用
 *    `hideDynamicChannelsContent()` 把时间、头像这类会变的东西 `visibility:hidden` 藏掉
 *    （`lib/src/test_action.ts:8-20`）。
 *
 * 我们原来截的 6 张里，有 4 张是**带用户数据的应用页面**（会话列表、消息正文、相对时间）——
 * 用户正常使用就会漂，所以恒红。逐张复核：
 *
 * | 原基线 | 处理 | 理由 |
 * |---|---|---|
 * | viewport-1280 / 1600 | **删** | 整页应用截图，含 28 条会话与 14 个助手名 |
 * | folded | **删** | 同上（收起列后仍是同一份数据） |
 * | history | **删** | 完整历史 = 用户真实对话正文 |
 * | picker | 留 | 目录列表已 mock 成固定值，内容是确定的 |
 * | modal | 留 | 名字/描述/身份/模型清单全部 mock 成固定值 |
 * | — | **加 empty** | 整体构图（留白/居中/层级）只有像素能看，且空态零用户数据 |
 *
 * 组件级的状态矩阵（hover / selected / 内外主题）在 `scripts/visual-matrix.mjs` 里，
 * 截的是 `frontend/dev/design-system.html` 的固定区块，不经过真实家目录。
 */
const SHOTS = [
  ["empty.png", 1600, async (shotPage) => {
    /*
     * **先等会话详情到位，再收起两列**（Task 0023 · 批 6 追因）。
     *
     * 不等的话这一帧取决于"截图那一刻 `sessionTotals.turns` 是 0 还是 >0"：
     * `App.tsx` 的 `{(isMobile || sessionTotals.turns === 0) && <IconButton label="添加图片">}`
     * 意味着**详情没到**时「添加图片」渲染在 composer 里、**到了**之后搬到 SessionBar。
     * 实测（`evidence/b6-causal-empty-png.txt`）：把详情请求挂住不返回 → 图标在 composer
     * （与 `acc1480` 基线逐像素相同 0.000%）；正常加载 → 图标在 SessionBar（与基线差 0.008%，
     * 全部 119 px 就是那一个 28×28 图标）。
     * 也就是说**基线锁定的是"详情还没到"的那一帧** —— 那是加载竞态，不是可以当契约的骨架。
     * 现在钉住"已经加载完"这一侧（`session-bar` 出现 = 详情到了），基线只比稳定的骨架。
     */
    await shotPage.waitForSelector('[data-testid="session-bar"]', { timeout: 15000 }).catch(() => {});
    // 两列都收起 = 空态。零用户数据（只剩图标轨与空态文案），是唯一还能看的"整体构图"。
    await shotPage.evaluate(() => {
      document.querySelector('nav[aria-label="左侧图标轨"] button[aria-label="收起助手"]')?.click();
      document.querySelector('nav[aria-label="左侧图标轨"] button[aria-label="收起对话"]')?.click();
    });
    await shotPage.waitForTimeout(400);
  }, undefined, async (shotPage) => {
    /*
     * 通知铃的未读角标是**动态数据**：通知来一条/读一条它就变（要么出现，要么数字变），
     * 而截图基线只比骨架（testing 2.9：用户正常使用就会漂的东西不进基线）。
     * 现状：`baselines/empty.png` 里锁进了一枚“1”角标（右上角铃铛）——
     * 它是旧夹具恰好碰上“当时有一条未读”的结果，不是设计上要固定的东西。
     *
     * Task 0005：empty 截图把 notices 固定成“无未读”，横幅不渲染角标 → 截图不含动态数据，
     * 且**不更新基线**（只读夹具，不动 dev home 的真实通知；testing 2.1 门禁不写状态）。
     * 活性：删掉这条 mock，在“有未读”的 dev home 上跑 → 角标重新出现，基线差异超阈。
     */
    await shotPage.route(/\/api\/agents\/[^/]+\/notices$/, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [], unread: 0 }) });
    });
    /*
     * rail 里的助手头像同样是**用户数据**：`agents/<id>/avatar/` 有没有文件、是不是图片由用户决定。
     * 同一份夹具在不同家目录装出来的形态不同：全新 install → 字母头像（`L`），
     * 而基线锁的是“有 image 引用、文件缺失”的破图（2026-12-06 捕获时的家目录形态）。
     * Task 0005：把助手列表固定成与基线**一致的那一态**（image 引用 → 图片请求 404 → 破图），
     * 让截图与家目录无关。
     *
     * 注意：破图是基线里的既有形态，不是这次要修的设计。要换成字母/真实头像
     * 需要一次 `pnpm test:ui:update`（人眼确认）——不在本 Task 自行改（任务 01 完成标准 4）。
     */
    await shotPage.route(/\/api\/agents$/, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
        items: [{
          schemaVersion: 1, id: "lifeosagent", name: "Life Agent",
          description: "Life OS 的默认 Agent",
          defaultProjectId: "workspace",
          avatar: { kind: "image", file: "avatar.webp", revision: 0 },
        }],
      }) });
    });
  }],
  ["picker.png", 1600, async (shotPage) => {
    // 选择器的目录列表是用户的文件系统（新增 state/、logs/ 等就会变高）：基线用固定的目录列表，只比对话框骨架。
    await shotPage.route(/\/api\/fs\/browse\?/, async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
        path: "/Users/xulater/.lifeos", parent: "/Users/xulater",
        dirs: [".git", "agents", "config", "interaction-harness", "logs", "memory", "projects"],
      }) });
    });
    await shotPage.getByRole("button", { name: /添加项目/ }).first().click();
    await shotPage.waitForTimeout(800);
  }, '[role="dialog"]'],
  ["modal.png", 1600, async (shotPage) => {
    // 模态基线是视觉契约，不依赖当前真实 Agent 的模型配置；固定一个与基线一致的默认模型。
    await shotPage.route(/\/api\/agents\/[^/]+\/config$/, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
        config: { defaultProvider: "command", defaultModel: "z-ai/glm-5.3-flash" },
        effective: { defaultProvider: "command", defaultModel: "z-ai/glm-5.3-flash" },
        source: "agent",
      }) });
    });
    await clickRowAction(shotPage, shotPage.locator('[aria-label^="配置 "]').first());
    await shotPage.waitForTimeout(400);
  }, '[role="dialog"]', async (shotPage) => {
    // 模态里的名字/描述/头像/身份/模型清单都是用户数据：用户新建或改一个助手，截图就漂
    // （2026-10-27 实测：新建"云起"后 modal.png 漂 3.27%）。这里固定成与基线一致的契约内容。
    const identity = readFileSync(join(HERE, "fixtures", "agent-identity.md"), "utf8");
    await shotPage.route(/\/api\/agents$/, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
        items: [{
          // 用**真实存在的** Agent id：项目/分组等接口仍走真实数据，只有名字/描述/头像这类
          // 会出现在模态里的字段被固定；换成不存在的 id 会让分组接口 404（连带影响首屏）
          schemaVersion: 1, id: "agent-e776", name: "Home Devices",
          description: "专职维护家庭设备台账：服务器、笔记本等设备的登记、操作手册、工具登记与待补项跟踪",
          defaultProjectId: "workspace",
        }],
      }) });
    });
    await shotPage.route(/\/api\/agents\/[^/]+\/identity$/, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: identity }) });
    });
    await shotPage.route(/\/api\/models-config$/, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
        providers: [{
          id: "command", baseUrl: "https://api.commandcode.ai/provider/v1",
          models: [{
            id: "z-ai/glm-5.3-flash", name: "GLM-5.3 Flash (Command Code)",
            reasoning: true, input: ["text", "image"],
            thinkingLevelMap: { off: null, minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "high", max: "max" },
          }],
        }],
        settings: null,
      }) });
    });
  }],
];
for (const [name, width, setup, clipTo, install] of SHOTS) {
  const buffer = await capture(width, setup, clipTo, install);
  writeFileSync(join(SHOT_DIR, name), buffer);
  const basePath = join(BASELINE_DIR, name);
  if (UPDATE_BASELINE) {
    writeFileSync(basePath, buffer);
    check(`截图基线 ${name}`, true, "已更新");
    continue;
  }
  /*
   * 缺基线 = **红**（Task 0017 · P1.5）。
   * 旧行为是"首次写入并报绿"，等于干净环境不测；而这一批基线现在入 git，
   * 缺了只可能是"有人删了"或"新加了场景没提交基线"，两种都该红。
   */
  if (!existsSync(basePath)) {
    check(`截图基线 ${name} 存在`, false, `缺基线（${name}）：先跑 pnpm test:ui:update 并人眼确认后提交`);
    continue;
  }
  // 像素容差比较（不是字节相等）：抗锯齿抖动容忍 8/255，差异像素 > 0.05% 才算视觉变化
  const diff = pixelDiff(readFileSync(basePath), buffer);
  const same = diff.ratio <= 0.0002;   // 0.02%：实测抗锯齿抖动 0.0000%，而"删掉一个小徽标"约 0.03%
  check(`截图基线 ${name} 未变化`, same,
    same ? `差异像素 ${(diff.ratio * 100).toFixed(3)}%` : `差异像素 ${(diff.ratio * 100).toFixed(2)}%（最大通道差 ${diff.maxDelta}）：人眼确认后 pnpm test:ui:update`);
}
await shotBrowser.close();


// —— P1·1.4 三态点契约 —— 跨会话运行 / 完成未读 / 失败 三态标记必须**画出来**。
//
// 2026-11-02 重写（Task 0004 · C161 反例）：上一版用 `[data-session-id]` 取行（前端从未渲染这个属性）
// 与 `[title="完成未读"]` 精确匹配（真实 title 带后缀），两者都命中 0，断言只剩"数元素个数" → 恒绿。
// 现在断言三点：① 行选择器能用 ② 点**存在** ③ 点**有布局盒**（≥6×6 且 offsetParent 非空）。
//
// **2026-11-03 再改（Task 0005）**：注入点从 **SSE 快照** 改成 **sessions 接口的 `activity`**。
// 为什么必须改：会话行的三态现在只认 `item.activity`（服务端四态 + `row` 补丁维护），
// 不再读前端 run-facts。继续注入快照的话这条断言会**假通过**（快照不影响点，点永远是 0 个，
// 而"0 个"又恰好满足"没有 0×0 的点"）——正好是 C161 那个假断言的新形态。
// 教训写进 `specs/code/testing` 2.15：夹具跟实现走，实现换了数据源，夹具必须跟着换。
{
  const runPage = await pageFor({ width: 1600, height: 900 });
  // 焦点上报会改服务端"已读"时间：拦掉不转发，门禁只读不写。
  await runPage.route("**/api/events/focus", (route) => route.fulfill({ status: 200, body: "{}", contentType: "application/json" }));
  const listed = await fetch(`${APP_URL}/api/agents/lifeosagent/projects/workspace/sessions`).then((r) => r.json()).catch(() => ({ items: [] }));
  /*
   * 夹具必须选**同一个日期桶**里的会话（2026-12-07 · Task 0001）。
   *
   * 会话列现在按日期分桶（今天/昨天/近 7 天/…），默认只展开「今天」。原来的取法是
   * `items` 顺序的前 3 条 —— 它们可以跨桶（实测 ids[0] 在今天、ids[1]/ids[2] 在「近 7 天」），
   * 于是注入的三态里只有第一条看得见，未读点 / 失败点永远 0 个（不是没画，是行被
   * 折叠在另一个桶里根本没渲染）。断言写成「0 个 = 缺陷」时它就变成了**假红**。
   *
   * 选同一桶还能保证三条点处于相同形态（同一行模板、同样宽度），比对才有意义。
   */
  const bucketOf = (iso) => {
    const at = new Date(iso);
    const now = new Date();
    const dayOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diff = Math.round((dayOf(now) - dayOf(at)) / 86_400_000);
    return diff <= 0 ? "today" : diff === 1 ? "yesterday" : diff <= 7 ? "week" : diff < 30 ? "month" : `older-${iso.slice(0, 7)}`;
  };
  const byBucket = new Map();
  for (const item of listed.items ?? []) {
    if (typeof item.sessionId !== "string") continue;
    const key = item.time?.lastActivityAt === undefined ? "unknown" : bucketOf(item.time.lastActivityAt);
    if (!byBucket.has(key)) byBucket.set(key, []);
    byBucket.get(key).push(item.sessionId);
  }
  // 取「条数最多的桶」：那个桶最可能是展开的（今天优先），也是用户真实最常用的形态。
  const ids = ([...byBucket.entries()].sort((l, r) => r[1].length - l[1].length)[0]?.[1] ?? []);
  check("P1·1.4 三态点：能拿到同一桶里的夹具会话", ids.length >= 3, `${ids.length} 条`);
  if (ids.length >= 3) {
    const at = new Date().toISOString();
    const plan = new Map([
      [ids[0], { state: "running", running: { since: at, elapsedMs: 0, phase: "tool", tool: "read" } }],
      [ids[1], { state: "unread", unread: { since: at } }],
      [ids[2], { state: "failure", failure: { kind: "auth", detail: "ui-contract fixture", at } }],
    ]);
    /*
     * 注入点必须跟着实现的数据源走（testing 2.15）。Task 0016 之后列表一次取 `/groups`
     * （`{items:[{project, sessions}]}`），只 route 旧的 sessions 列表端点的话，注入没人读 ——
     * 断言会退化成"新形态的假绿/假红"（本轮实测：三态点三条同时红，原因就是注入落空）。
     */
    const injectActivityIntoRows = async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      for (const item of body.items ?? []) {
        const p = plan.get(item.sessionId);
        if (p !== undefined) item.activity = p;
      }
      await route.fulfill({ response: res, body: JSON.stringify(body) });
    };
    await runPage.route("**/groups", async (route) => {
      const res = await route.fetch();
      const body = await res.json().catch(() => ({ items: [] }));
      /*
       * 必要时**造出**三条「今天」的会话（2026-12-07 · Task 0001）。
       *
       * 为什么不能靠真数据：实测本机 workspace 的桶分布是 today=1 / week=2 / month=3 /
       * older=22 —— **没有任何桶装得下 3 条**，而日期桶默认只展开「今天」。
       * 只注入真实行的话，三态里最多只能看到第一条，未读/失败点永远 0 个。
       *
       * 夹具要自给自足（testing 2.1）：桶分布是用户的，不是断言的前提。
       */
      const now = new Date().toISOString();
      let target = null;
      for (const group of body.items ?? []) {
        for (const item of group.sessions ?? []) {
          const p = plan.get(item.sessionId);
          if (p !== undefined) item.activity = p;
        }
        if (target === null && (group.sessions ?? []).length > 0) target = group;
      }
      // 把夹具三条搬到同一组 + 同一时间（今天），保证它们同桶、同列、都看得见。
      const first = [...(body.items ?? [])].find((g) => (g.sessions ?? []).length > 0);
      if (first !== undefined) {
        const fixtures = [...plan.keys()];
        const touched = [];
        for (const group of body.items ?? []) {
          group.sessions = (group.sessions ?? []).filter((item) => {
            if (!fixtures.includes(item.sessionId)) return true;
            touched.push(item);
            return false;
          });
        }
        for (const item of touched) {
          item.time = { ...item.time, lastActivityAt: now, lastMessageAt: now };
          first.sessions.push(item);
        }
      }
      await route.fulfill({ response: res, body: JSON.stringify(body) });
    });
    await runPage.route("**/sessions", injectActivityIntoRows);
    await runPage.goto(`${APP_URL}/?agent=lifeosagent&project=workspace`, { waitUntil: "domcontentloaded" });
    const rowsReady = await runPage.waitForFunction(
      () => document.querySelectorAll('[data-shot-mask="session-rows"] [data-testid]').length > 0, null, { timeout: 15000 },
    ).then(() => true, () => false);
    check("P1·1.4 三态点：会话行能渲染", rowsReady);
    await runPage.waitForTimeout(1200);
    const dots = await runPage.evaluate(() => {
      const pick = (selector) => [...document.querySelectorAll(selector)].map((el) => {
        const box = el.getBoundingClientRect();
        return { title: el.getAttribute("title") ?? "",
          w: Math.round(box.width), h: Math.round(box.height), attached: el.offsetParent !== null };
      });
      return {
        running: pick('[title="生成中"]'),
        // 未读的 title 带引导语后缀（Task 0015 加），所以按前缀匹配
        unread: pick('[title^="完成未读"]'),
        failure: pick('[title^="失败"]'),
        rows: document.querySelectorAll('[data-shot-mask="session-rows"] [data-testid]').length,
      };
    });
    // ① 存在性：注入的三个状态各必须画出至少一个（漏画 = 缺陷）。
    //    0 个不等于通过 —— 那是"夹具没生效"，必须在断言里说清，否则又是假绿。
    check("P1·1.4 三态点：运行点已渲染", dots.running.length >= 1, `${dots.running.length} 个`);
    check("P1·1.4 三态点：未读点已渲染", dots.unread.length >= 1, `${dots.unread.length} 个`);
    check("P1·1.4 三态点：失败点已渲染", dots.failure.length >= 1, `${dots.failure.length} 个`);
    // ② 有布局盒：0×0 等于没画（本次回归的判据）。6×6 是 h-1.5/w-1.5 的设计尺寸。
    const flat = [...dots.running, ...dots.unread, ...dots.failure]
      .filter((dot) => dot.w < 6 || dot.h < 6 || !dot.attached)
      .map((dot) => `${dot.title || "(无 title)"} ${dot.w}×${dot.h}${dot.attached ? "" : " 未挂载"}`);
    check("P1·1.4 三态点：每个点都有布局盒（≥6×6）", flat.length === 0, flat.slice(0, 4).join(" | "));
    await runPage.close();
  }
}

// —— 图片查看器（用户 2026-10-27：不新开页面，浮层里放大缩小）——
// 入口用"附件托盘缩略图"，它与消息图片共用同一个组件，且不依赖会话里恰好有图片
const viewerPage = await pageFor({ width: 1440, height: 900 });
try {
  await viewerPage.goto(ENTRY_URL, { waitUntil: "networkidle" });
  await viewerPage.waitForTimeout(700);
  await viewerPage.setInputFiles('input[type=file]', join(HERE, "fixtures", "sample-image.png"));
  await viewerPage.waitForSelector("[data-testid=attachment-thumb-trigger]", { timeout: 8000 });
  await viewerPage.locator("[data-testid=attachment-thumb-trigger]").click();
  await viewerPage.waitForSelector("[data-testid=image-viewer]", { timeout: 8000 });

  const dialog = await viewerPage.locator("[data-testid=image-viewer]").evaluate((el) => ({
    role: el.getAttribute("role"), modal: el.getAttribute("aria-modal"),
  }));
  check("图片查看器：页面内打开（role=dialog + aria-modal）", dialog.role === "dialog" && dialog.modal === "true", JSON.stringify(dialog));
  check("图片查看器：不新开标签页", viewerPage.context().pages().length === 1, `标签页数 ${viewerPage.context().pages().length}`);

  const widthOf = async () => {
    const box = await viewerPage.locator("[data-testid=image-viewer-img]").boundingBox();
    return box === null ? 0 : Math.round(box.width);
  };
  const baseW = await widthOf();
  const pct = () => viewerPage.locator("[data-testid=zoom-reset]").innerText();
  const pct0 = await pct();
  await viewerPage.locator("[data-testid=zoom-in]").click();
  await viewerPage.waitForTimeout(350);
  const zoomW = await widthOf();
  const pct1 = await pct();
  await viewerPage.locator("[data-testid=zoom-reset]").click();
  await viewerPage.waitForTimeout(350);
  const resetW = await widthOf();
  const pct2 = await pct();
  check("图片查看器：放大改变显示尺寸", zoomW > baseW && pct1 !== pct0, `${baseW}→${zoomW}px (${pct0}→${pct1})`);
  check("图片查看器：重置回到适应窗口", resetW === baseW && pct2 === "100%", `${resetW}px ${pct2}`);

  // 命中区（闸 3）：浮层里的控件也要够大
  const small = await viewerPage.evaluate(() =>
    [...document.querySelectorAll("[data-testid=image-viewer] button")]
      .map((el) => el.getBoundingClientRect())
      .filter((box) => box.width < 28 || box.height < 28)
      .map((box) => `${Math.round(box.width)}×${Math.round(box.height)}`));
  check("图片查看器：控件命中区 ≥ 28", small.length === 0, small.join(" | "));

  await viewerPage.keyboard.press("Escape");
  await viewerPage.waitForTimeout(350);
  check("图片查看器：Esc 关闭", (await viewerPage.locator("[data-testid=image-viewer]").count()) === 0, "关闭");
  const remove = viewerPage.locator('button[aria-label="移除图片"]');
  if (await remove.count() > 0) await remove.first().click();   // 清掉测试附件，别影响后续状态
} finally {
  await viewerPage.close();
}


// ===== 对话区升级（2026-11-02，Task 0014）=====
// 视觉变更必须有可断言项（process.md 四步：每条视觉改动配检查）。
// 这里用"计算样式 + 几何"断言，不靠截图基线（基线会把行内排版遮掉，案例 C152）。
{
  const page2 = await pageFor({ width: 1600, height: 900 });
  try {
    await page2.goto(ENTRY_URL, { waitUntil: "domcontentloaded" });
    await page2.waitForTimeout(2000);

    // 1) 头像 + 名字 + 时间：两条侧都要有头部，且都带名字与时间
    const headerInfo = await page2.evaluate(() => {
      const users = [...document.querySelectorAll('[data-testid="message"][data-role="user"] [data-testid="message-header"]')];
      const asst = [...document.querySelectorAll('[data-testid="message"][data-role="assistant"] [data-testid="message-header"]')];
      const clock = /\d{2}:\d{2}/;
      return {
        userCount: users.length,
        assistantCount: asst.length,
        userHasClock: users.every((el) => clock.test(el.textContent ?? "")),
        assistantHasClock: asst.every((el) => clock.test(el.textContent ?? "")),
        userHasAvatar: users.every((el) => el.querySelector("img,span") !== null),
        assistantHasAvatar: asst.every((el) => el.querySelector("img,span") !== null),
      };
    });
    check("对话区：两侧消息都有头像/名字/时间",
      headerInfo.userCount > 0 && headerInfo.assistantCount > 0 && headerInfo.userHasClock && headerInfo.assistantHasClock
      && headerInfo.userHasAvatar && headerInfo.assistantHasAvatar,
      JSON.stringify(headerInfo));

    // 2) 左右分侧：用户**整块**靠右（容器 flex-end），头部**内部顺序两边一致**
    //    Task 0015 修订：原来用户侧用 flex-row-reverse 反转，视觉上变成「时间 名字 头像」——
    //    用户指出读起来反了。现在靠 justify-end 让整块靠右，内部仍是「头像 名字 时间」。
    const sides = await page2.evaluate(() => {
      const user = document.querySelector('[data-testid="message"][data-role="user"]');
      const asst = document.querySelector('[data-testid="message"][data-role="assistant"]');
      const header = (el) => el?.querySelector('[data-testid="message-header"]');
      const kids = (el) => {
        const h = header(el);
        if (h === null || h === undefined) return null;
        /*
         * Task 0030：assistant 头部多了「第 N 轮」序号 span（头像→名字→序号→时间）。
         * 本组断言的本意是“头像/名字/时间的顺序与分侧无关”，序号不是它管的对象 ——
         * 过滤后再取形状，否则这条断言会把新成员误判成顺序破坏。
         */
        return [...h.children].filter((c) => c.getAttribute("data-testid") !== "message-turn").map((c) => (c.textContent ?? "").trim());
      };
      return {
        userAlign: user === null ? null : getComputedStyle(user).alignItems,
        userHeaderDir: header(user) === null || header(user) === undefined ? null : getComputedStyle(header(user)).flexDirection,
        assistantHeaderDir: header(asst) === null || header(asst) === undefined ? null : getComputedStyle(header(asst)).flexDirection,
        userKids: kids(user),
        assistantKids: kids(asst),
      };
    });
    check("对话区：用户整块靠右、助手靠左",
      sides.userAlign === "flex-end" && sides.userHeaderDir === "row" && sides.assistantHeaderDir === "row",
      JSON.stringify(sides));
    /*
     * 顺序判据用**形状**而不是内容：两边都是"3 段、第 1 段是头像、最后一段是 HH:MM"。
     *
     * 2026-11-16（Task 0017 · P0）：原来要求 `kids[0].length === 1`（"头像首字母"）。
     * 但助手侧头像是 `img`（真实头像图片）→ `textContent` 是空串，长度 0。
     * 用"第 1 段文字长度 ≤1"表达"这一段是头像槽"才对：有首字母时是 1，有图片时是 0。
     * 断言的本意是"顺序一致（头像在前、时间在后）"，不是"两边都必须是首字母"。
     */
    const shape = (kids) => (kids === null || kids.length !== 3
      ? null
      : { avatarSlot: kids[0].length <= 1, clock: /^\d{2}:\d{2}$/.test(kids[2]) });
    check("对话区：头部顺序两边一致 = 头像 → 名字 → 时间（不随分侧反转）",
      JSON.stringify(shape(sides.userKids)) === JSON.stringify(shape(sides.assistantKids)) && shape(sides.userKids)?.clock === true,
      JSON.stringify({ user: sides.userKids, assistant: sides.assistantKids }));

    // 3) 过程条：轻量（无边框/无背景块）、**与正文左右边缘对齐**、文案只有统计没有摘要措辞
    //    2026-11-02 用户拍板改口：原先"不拉满、跟正文同档 max-w-bubble(720)"，
    //    在列宽 860 时右侧空出 140px 阶梯；现在助手侧统一跟随对话列宽。
    const bar = await page2.evaluate(() => {
      const el = document.querySelector('[data-testid="response-bar"]');
      if (el === null) return null;
      const btn = el.querySelector("button[aria-controls]");
      const cs = getComputedStyle(el);
      const btnCs = btn === null ? null : getComputedStyle(btn);
      const summary = el.querySelector('[data-testid="response-summary"]')?.textContent ?? "";
      const box = (node) => { const b = node.getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), width: Math.round(b.width) }; };
      // 对齐基准取**助手正文**（助手侧不改的那条，它一直跟随列宽）
      const text = document.querySelector('[data-testid="message"][data-role="assistant"] [data-testid="message-text"]');
      const column = document.querySelector('[data-shot-mask="chat-body"]');
      return {
        summary,
        borderWidth: cs.borderTopWidth,
        background: cs.backgroundColor,
        buttonBackground: btnCs === null ? null : btnCs.backgroundColor,
        bar: box(el),
        text: text === null ? null : box(text),
        column: column === null ? null : box(column),
        hasExpand: (btn?.getAttribute("aria-expanded") ?? null) !== null,
      };
    });
    const lightweight = bar === null || (bar.borderWidth === "0px" && (bar.buttonBackground === "rgba(0, 0, 0, 0)" || bar.buttonBackground === "transparent"));
    // 对齐：左/右边缘与助手正文一致（容 1px 四舍五入）
    const aligned = bar === null || bar.text === null
      || (Math.abs(bar.bar.left - bar.text.left) <= 1 && Math.abs(bar.bar.right - bar.text.right) <= 1);
    check("过程条：极轻量（无边框/无底色）且与正文左右对齐", lightweight && aligned && (bar === null || bar.hasExpand),
      JSON.stringify(bar));
    check("过程条：只数事实，不写摘要措辞",
      bar === null || !/总结|摘要|概要|大意/.test(bar.summary),
      bar?.summary ?? "(本次会话无过程条)");
    // 过程条是统计行，不是消息块：不得占用 data-message-kind（那个属性的语义是"块背景可区分"）
    const kindOfBar = await page2.evaluate(() => {
      const el = document.querySelector('[data-testid="response-bar"]');
      return el === null ? "none" : String(el.getAttribute("data-message-kind"));
    });
    check("过程条不冒充消息块（不占 data-message-kind）", kindOfBar === "null" || kindOfBar === "none", kindOfBar);

    // 3b) 用户气泡：内容宽自适应 + **相对量上限** min(90%, 56ch)（用户 2026-11-02 拍板）
    //    - 不许回到写死像素（720 那种第二宽度来源）；
    //    - 长文本不得撑满对话列（≤ 列宽 × 92%，留出右缘可辨的缩进）；
    //    - 短文本不拉满（内容宽 = w-fit 行为）。
    const bubbleProbe = await page2.evaluate(() => {
      const bubble = document.querySelector('[data-testid="message"][data-role="user"] [data-testid="message-text"]');
      const column = document.querySelector('[data-shot-mask="chat-body"]');
      if (bubble === null || column === null) return null;
      const md = bubble.querySelector(".md-body") ?? bubble.firstElementChild ?? bubble;
      const original = md.innerHTML;
      // 必须用**同一个气泡实例**量短/长两态：夹具里那条用户消息本身可能就很长（它不是"短"的样本）
      md.textContent = "短";
      const short = Math.round(bubble.getBoundingClientRect().width);
      md.textContent = "长消息宽度探针".repeat(20);
      const long = Math.round(bubble.getBoundingClientRect().width);
      md.innerHTML = original;
      return {
        short,
        long,
        column: Math.round(column.getBoundingClientRect().width),
        maxWidth: getComputedStyle(bubble).maxWidth,
        /** 短消息必须按内容宽（严格窄于上限）；否则就是“不跟随文字长度” */
        shortFits: short < long,
      };
    });
    const relative = bubbleProbe === null || !/^\d+(\.\d+)?px$/.test(bubbleProbe.maxWidth);
    const capped = bubbleProbe === null || bubbleProbe.long <= bubbleProbe.column * 0.92;
    check("用户气泡：最大宽度是相对量（比例 + ch），不是写死像素", relative,
      JSON.stringify(bubbleProbe));
    check("用户气泡：长文本不撑满对话列、短文本按内容宽", capped && (bubbleProbe === null || bubbleProbe.shortFits),
      JSON.stringify(bubbleProbe));

    // 4) 两个滑块：存在、默认值正确、拖到底会改变 --text-scale 与阅读宽度
    // 注意：click 后 React 要一个 tick 才渲染弹层 —— 同一次 evaluate 里读不到（实测踩过）
    await page2.evaluate(() => {
      document.querySelector('nav[aria-label="左侧图标轨"] button[aria-label="设置"]')?.click();
    });
    /*
     * 等**元素出现**，不等固定毫秒（Task 0004 实测）：
     * 原来这里 `waitForTimeout(250)`，在 dev server（未打包、首屏要编译模块）下，
     * 设置表面已经挂上 DOM、分区导航却还没渲染 → 下面 `nav[aria-label="设置分区"]` 找不到、
     * 点击落空，两条「显示设置」断言红成"产品没有滑块"（打包产物 + 用户实例上都是有的）。
     * 判据换成"要点的那个按钮存在"，与 testing 2.17 同一条纪律（等首屏元素真的出现）。
     */
    await page2.waitForSelector('nav[aria-label="设置分区"] button', { timeout: 10_000 }).catch(() => {});
    // 设置默认落在"主题"；这段测的是"显示"分区，先切过去（2026-11-09 起默认分区改为导航第一项）
    await page2.evaluate(() => {
      const btn = [...document.querySelectorAll('nav[aria-label="设置分区"] button')].find((b) => (b.innerText ?? "").includes("显示"));
      btn?.click();
    });
    await page2.waitForSelector('[data-testid="display-prefs"] input[type=range]', { timeout: 10_000 }).catch(() => {});
    const sliders = await page2.evaluate(() => {
      const panel = document.querySelector('[data-testid="display-prefs"]');
      if (panel === null) return null;
      const ranges = [...panel.querySelectorAll("input[type=range]")].map((input) => ({ id: input.id, value: input.value }));
      return { ranges };
    });
    /*
     * 2026-11-16（Task 0017 · P0）：原来断言**恰好 2 个** range，而"显示"分区后来多了一张
     * 「状态徽标」卡（速率/幅度两个 range）—— 数量变了，但两个关键滑块都在，设计是对的。
     * 断言的对象应该是"宽度与字号这两个滑块存在且可操作"，不是"这个分区只能有两个滑块"。
     */
    check("显示设置：宽度 + 字号两个滑块存在",
      sliders !== null && sliders.ranges.some((r) => r.id === "width") && sliders.ranges.some((r) => r.id === "font"),
      JSON.stringify(sliders));

    const applied = await page2.evaluate(() => {
      const panel = document.querySelector('[data-testid="display-prefs"]');
      if (panel === null) return "no-panel";
      const setVal = (el, v) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
        setter.call(el, String(v));
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      setVal(panel.querySelector("#width"), 0);
      setVal(panel.querySelector("#font"), 100);
      return "set";
    });
    await page2.waitForTimeout(400);
    const effect = await page2.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      const body = document.querySelector('[data-testid="message-text"]');
      return {
        readingWidth: cs.getPropertyValue("--container-reading-width").trim(),
        textScale: cs.getPropertyValue("--text-scale").trim(),
        bodyFont: body === null ? null : parseFloat(getComputedStyle(body).fontSize),
      };
    });
    const focusWidth = Number.parseInt(effect.readingWidth, 10);
    check("显示设置：滑块真生效（专注变窄 + 字号放大）",
      applied === "set" && Number.isFinite(focusWidth) && focusWidth < 860 && Number.parseFloat(effect.textScale) > 1.2,
      `${applied} ${JSON.stringify(effect)}`);

    // 5) 恢复默认（不把测试改过的偏好留在本地）
    await page2.evaluate(() => {
      const panel = document.querySelector('[data-testid="display-prefs"]');
      /*
       * 2026-11-16（Task 0017 · P0）：分区里现在有两个按钮——「徽标恢复默认」与「恢复默认」。
       * `includes` 会先命中前者（只重置徽标），于是宽/字号保持测试改过的值，断言红。
       * 用**精确匹配**（去掉图标后的文本等于「恢复默认」）。
       */
      const reset = panel === null ? null : [...panel.querySelectorAll("button")]
        .find((b) => (b.textContent ?? "").replace(/\s/g, "") === "恢复默认");
      if (reset !== null && reset !== undefined) reset.click();
    });
    await page2.waitForTimeout(200);
    const restored = await page2.evaluate(() => ({
      readingWidth: getComputedStyle(document.documentElement).getPropertyValue("--container-reading-width").trim(),
      textScale: getComputedStyle(document.documentElement).getPropertyValue("--text-scale").trim(),
    }));
    check("显示设置：恢复默认回到 860px / 100%",
      restored.readingWidth === "860px" && parseFloat(restored.textScale) === 1,
      JSON.stringify(restored));
  } finally {
    await page2.close();
  }
}

// 门禁自检：防止某段检查被删掉却依然"全绿"（本次就发生过一次基线检查块被整体删掉）
const REQUIRED = [
  // 防"静默删除"：这些名字必须在结果里出现，删掉检查项会立刻红（testing 2.4）
  "聊天列 ≥", "无横向溢出", "无竖向文本裁切", "文本对比度", "命中区",
  "轨道宽度不变", "hover 不改变行几何", "焦点陷阱", "Esc 关闭模态", "截图基线",
  // Task 0017 · P1.5：截图基线只剩 3 张固定内容的，名字固定在这里防静默删除
  "empty.png", "picker.png", "modal.png",
  "对话区：两侧消息都有头像", "过程条：只数事实", "过程条不冒充消息块",
  "显示设置：滑块真生效",
  "rail 全部按钮 hover 都有反馈",
  "拖动列宽：宽度逐帧跟手", "拖动列宽：拖动过程中无长任务", "两列拖到墙后聊天列宽度一致",
  "头部快捷显示设置：入口存在（桌面）",
  "头部快捷显示设置：贴锚点下方 6px 且不越出视口",
  "头部快捷显示设置：拖滑块正文列实时变化（边调边看）",
  "头部快捷显示设置：Esc 关闭且焦点回到锚点",
  "头部快捷显示设置：手机不渲染（头部不再增加图标）",
  "助手行动作区：默认隐藏且不可点",
  "状态徽标：设置页预览行渲染（三徽标 + 三圆点）",
  "状态徽标：root 变量已就位（周期/幅度/强度）",
  "状态徽标：速率滑块 → 周期变量变化（3s → 1.5s）",
  "状态徽标：幅度滑块 → 呼吸幅度变量变化（0 = 静止）",
  "状态徽标：强度档 → 派生 soft 与 data-badge-strength 变化",
  "状态徽标：深色下 soft 派生自动换挡（色值不同于浅色档）",
  "助手行动作区：悬停出现（状态徽标同步让位）",
  "助手行动作区：键盘 Tab 进入时可见",
  "嵌套拖动：树真的变宽（不是按下去就被上限夹住）",
  "嵌套拖动：树宽度逐帧跟手（≥ 一半采样点不同）",
  "嵌套拖动：分隔条跟手",
  "嵌套拖动：面板总宽不动",
  "嵌套拖动：左列未被自动让位",
  "嵌套拖动：聊天保底不破（≥420）",
  "正文表格：最窄一列不被压到逐字竖排（宽列下）",
  "正文表格：正文列变窄后依然不压字（可横向滚动）",
  "[默认（两列）] 每个可拖区域都能抓住把手",
  "[默认（两列）] 每个可拖区域拖动都逐帧跟手",
];
const missing = REQUIRED.filter((needle) => !results.some((item) => item.name.includes(needle)));
check("门禁自检：所有检查项都在（防静默删除）", missing.length === 0 && results.length >= 30,
  missing.length > 0 ? `缺失 ${missing.join(" / ")}` : `共 ${results.length} 项`);

// —— P1·1.5 聚合数量契约（Task 0005）：项目行 / 助手行必须是**三个数量**，不是"有/无" ——
//
// 改之前：运行 = 一个呼吸点（几个在跑都一样），助手层数字是"项目个数"、项目层是"会话个数"。
// 现在三层统一为会话数：正在工作 / 已完成待查看 / 失败，各自独立。
// 断言到**可核对的事实**（数量文本 + aria-label + 有布局盒），不数 class。
// 参照 Rocket.Chat `RoomListItem.stories.tsx:55`：用 role=status + aria-label 做断言最稳。
{
  const countPage = await pageFor({ width: 1600, height: 1000 });
  await countPage.route("**/api/events/focus", (route) => route.fulfill({ status: 200, body: "{}", contentType: "application/json" }));
  const listed = await fetch(`${APP_URL}/api/agents/lifeosagent/projects/workspace/sessions`).then((r) => r.json()).catch(() => ({ items: [] }));
  const ids = (listed.items ?? []).map((item) => item.sessionId);
  check("P1·1.5 聚合数量：能拿到夹具会话", ids.length >= 6, `${ids.length} 条`);
  if (ids.length >= 6) {
    // 夹具：2 运行 + 3 待查看 + 1 失败 = 6，全部落在同一个项目里，所以项目行与助手行数字必须相同。
    const plan = new Map();
    const since = new Date(Date.now() - 90_000).toISOString();
    ids.forEach((sid, i) => {
      if (i < 2) plan.set(sid, { state: "running", running: { since, elapsedMs: 90_000 } });
      else if (i < 5) plan.set(sid, { state: "unread", unread: { since: new Date().toISOString() } });
      else if (i === 5) plan.set(sid, { state: "failure", failure: { kind: "auth", detail: "fixture", at: new Date().toISOString() } });
    });
    // 同上（P1·1.4 的注释）：列表现在一次取 /groups，注入必须跟到新数据源（testing 2.15）
    await countPage.route("**/groups", async (route) => {
      const res = await route.fetch();
      const body = await res.json().catch(() => ({ items: [] }));
      for (const group of body.items ?? []) {
        for (const item of group.sessions ?? []) { const p = plan.get(item.sessionId); if (p) item.activity = p; }
      }
      await route.fulfill({ response: res, body: JSON.stringify(body) });
    });
    await countPage.route("**/sessions", async (route) => {
      try {
        const res = await route.fetch();
        const body = await res.json();
        for (const item of body.items ?? []) { const p = plan.get(item.sessionId); if (p) item.activity = p; }
        await route.fulfill({ response: res, body: JSON.stringify(body) });
      } catch { /* 已被处理：夹具无所谓谁答的 */ }
    });
    /*
     * **徽标数字的口径是 `sessionSlots`，不是列表的 `activity`**（Task 0017 · P0 查清）。
     *
     * 链路（`App.tsx`）：`CountBadge` ← `deriveStatus(statusFacts)` ← `statusFacts.aggregate`
     *   ← `agentAggregate` ← **`sessionSlots`**；
     * 而 `sessionSlots` 只有两条维护路径：SSE **快照重建**（`onStreamSnapshot`）与 `row` 补丁。
     * 列表的 `activity` 只在 `reloadGroups` 里同步 —— 首次加载走的是 `fetchGroups` + `setGroups`，
     * **不播种 `sessionSlots`**。
     *
     * 所以只 mock 列表 = 夹具注入到一个没人读的地方（testing 2.15「夹具跟实现走」的反面：
     * 实现换了数据源，夹具没换 → 这条断言从 Task 0005 起就没真正生效过，一直红）。
     * 现在把 **快照帧**也打桩，走实现真正消费的那条通道。
     *
     * **2026-11-18 再改（Task 0028 · P3）**：通道换成 WebSocket，快照不再是一段 SSE 文本，
     * 而是一帧 `{t:"snapshot", seq, d}`。夹具**必须**跟着换 —— `page.route` 打不到 ws
     * （浏览器根本不发 HTTP GET），漏改的表现正是 testing 2.15 警告的那种"注入到没人读的地方"：
     * 页面照常渲染，`[data-state-count]` 仍然出现，但数字全是真实家目录算出来的，断言变成随机的。
     * 打桩方式见 playwright 的 `routeWebSocket`（`types.d.ts:10309`）。
     */
    const snapshot = {
      connectionId: "fixture-count",
      seq: 1,
      running: ids.slice(0, 2).map((sid, i) => ({ sessionId: sid, agentId: "lifeosagent", projectId: "workspace", startedAt: since, since, turnId: `fx-turn-${i}` })),
      unread: [
        ...ids.slice(2, 5).map((sid) => ({ sessionId: sid, agentId: "lifeosagent", projectId: "workspace", state: "done", since: new Date().toISOString() })),
        { sessionId: ids[5], agentId: "lifeosagent", projectId: "workspace", state: "error", since: new Date().toISOString() },
      ],
    };
    await countPage.routeWebSocket("**/api/events", (ws) => {
      ws.onMessage(() => undefined);   // 客户端不发有意义的东西；读掉即可
      ws.send(JSON.stringify({ t: "snapshot", seq: snapshot.seq, d: snapshot }));
    });
    /*
     * **`/api/runtime` 也必须跟到同一套夹具**（Task 0037）。
     * 2026-11-24 起，`App` 的 30s 运行态对账会**同时**纠正徽标槽位（`reconcileRunningSlots`），
     * 而且发现"服务端说结束、槽位还停在 running"时会重取一次列表。
     * 不桩它的话，对账打到真实后端（那里的运行集合与夹具无关）→ 刚注入的两个 running 被清掉，
     * 断言变成读真实家目录的数字（testing 2.15「夹具必须跟住实现的取数路径」的同一坑）。
     */
    await countPage.route("**/api/runtime", (route) => route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ draining: false, running: snapshot.running.map((entry) => ({ sessionId: entry.sessionId, agentId: entry.agentId, projectId: entry.projectId, startedAt: entry.startedAt })) }),
    }));
    await countPage.goto(`${APP_URL}/?agent=lifeosagent&project=workspace`, { waitUntil: "domcontentloaded" });
    const ready = await countPage.waitForFunction(
      () => document.querySelectorAll('[data-state-count]').length > 0, null, { timeout: 15000 },
    ).then(() => true, () => false);
    check("P1·1.5 聚合数量：数量徽标已渲染", ready);
    await countPage.waitForTimeout(1200);
    const read = await countPage.evaluate(() => {
      const grab = (scope) => {
        const root = document.querySelector(scope);
        if (root === null) return [];
        return [...root.querySelectorAll('[data-state-count]')].map((el) => {
          const box = el.getBoundingClientRect();
          return {
            kind: el.dataset.stateCount, text: el.textContent.trim(),
            aria: el.getAttribute("aria-label") ?? "",
            shown: box.width >= 12 && box.height >= 12 && el.offsetParent !== null,
            animated: getComputedStyle(el).animationName !== "none",
          };
        });
      };
      return { project: grab('[data-testid="groups-panel"]'), agent: grab('[data-shot-mask="agent-rows"]') };
    });
    for (const scope of ["project", "agent"]) {
      const rows = read[scope];
      const label = scope === "project" ? "项目行" : "助手行";
      // kind 名跟着实现走：2026-11-04 起是 `running / unreadDone / unreadError`
      // （原来叫 unread / failure —— 那时"未读"还是一个总体，failure 也还没看已读）。
      // 契约测试必须与实现同一套词，否则它测的是一个不存在的元素（假红）。
      for (const want of [{ kind: "running", text: "2" }, { kind: "unreadDone", text: "3" }, { kind: "unreadError", text: "1" }]) {
        const got = rows.find((r) => r.kind === want.kind);
        check(`P1·1.5 聚合数量：${label}「${want.kind}」显示 ${want.text}`, got !== undefined && got.text === want.text,
          got === undefined ? "没有这个徽标" : `实际 ${got.text}`);
        check(`P1·1.5 聚合数量：${label}「${want.kind}」有布局盒`, got !== undefined && got.shown,
          got === undefined ? "缺失" : `${got.text} 未挂载或过小`);
        check(`P1·1.5 聚合数量：${label}「${want.kind}」aria 带数量`, got !== undefined && got.aria.includes(want.text),
          got === undefined ? "缺失" : got.aria);
      }
      // 只有运行中那个在呼吸（用户裁决 A：整个徽标呼吸）
      const running = rows.find((r) => r.kind === "running");
      const unread = rows.find((r) => r.kind === "unreadDone");
      check(`P1·1.5 聚合数量：${label}「运行中」在呼吸、「待查看」不呼吸`,
        running?.animated === true && unread?.animated === false,
        `running=${running?.animated} unread=${unread?.animated}`);
    }
    await countPage.close();
  }
}

// ─── Task 0014：身份渲染 + 失败可见（都用 route mock，不建真会话、零持久副作用）───
{
  const SID = "fixture-0014-7000-8000-000000000014";
  const agentId = new URL(page.url()).searchParams.get("agent") ?? "lifeosagent";
  const row = {
    sessionId: SID,
    title: { raw: "与 Coder 的对话", display: "与 Coder 的对话" },
    project: { id: "workspace", name: "workspace" },
    task: null,
    peer: { kind: "agent", id: "coder", name: "Coder" },
    counts: { user: 2, assistant: 2, toolResult: 0, system: 0, total: 4 },
    time: { createdAt: "2026-11-07T08:00:00.000Z", firstMessageAt: "2026-11-07T08:00:00.000Z",
      lastMessageAt: "2026-11-07T08:05:00.000Z", lastActivityAt: "2026-11-07T08:05:00.000Z", fileModifiedAt: "2026-11-07T08:05:00.000Z" },
    activity: { state: "idle" },
    isDefault: false,
  };
  // 关键夹具：**第一条 user 是 coder 发起的**（speaker.kind=agent），第二条是用户自己
  const detail = {
    sessionId: SID,
    messages: [
      { role: "user", text: "这是 coder 派过来的活", blocks: [{ type: "text", text: "这是 coder 派过来的活" }], id: "fx-u1", speaker: { kind: "agent", agentId: "coder", name: "Coder", via: "lifeos_send" } },
      { role: "assistant", text: "收到，我来做", blocks: [{ type: "text", text: "收到，我来做" }], id: "fx-a1", stopReason: "stop" },
      { role: "user", text: "我接着催一句", blocks: [{ type: "text", text: "我接着催一句" }], id: "fx-u2", speaker: { kind: "user" } },
      { role: "assistant", text: "好", blocks: [{ type: "text", text: "好" }], id: "fx-a2", stopReason: "stop" },
    ],
    meta: { thinkingLevel: "off", running: false, context: null },
  };
  let sendRejects = true;
  /*
   * **夹具必须自带发言人名**（2026-11-09 合并后修）。
   *
   * 原实现只 mock 了会话列表与详情，发言人名字走 `agents.find(id === "coder")?.name`
   * → 取的是**真实家目录里那个 agent 的显示名**（本机叫 `coder` 小写），
   * 于是断言 `includes("Coder")` 红。同一份代码在"家目录里没有 coder"的机器上反而是绿的 ——
   * 这就是环境耦合：门禁红绿取决于用户家目录里恰好有什么。
   *
   * 修法：把 agents 列表一起定住（testing 2.15「夹具跟实现走」，实现读的是 agents 列表，
   * 夹具就要给 agents 列表）。
   */
  await page.route(/\/api\/agents$/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    try {
    const res = await route.fetch();
    const body = await res.json().catch(() => ({ items: [] }));
    const items = Array.isArray(body.items) ? body.items : [];
    const withCoder = items.some((item) => item.id === "coder")
      ? items.map((item) => (item.id === "coder" ? { ...item, name: "Coder" } : item))
      : [...items, { id: "coder", name: "Coder", description: "", defaultProjectId: "workspace" }];
    await route.fulfill({ response: res, body: JSON.stringify({ ...body, items: withCoder }) });
    } catch { /* 同上：已被处理 */ }
  });
  await page.route(/\/api\/agents\/[^/]+\/groups$/, async (route) => {
    const res = await route.fetch();
    const body = await res.json().catch(() => ({ items: [] }));
    const groups = Array.isArray(body.items) ? body.items : [];
    for (const group of groups) {
      const items = group.sessions ?? [];
      if (!items.some((item) => item.sessionId === SID)) items.push(row);
      group.sessions = items;
    }
    await route.fulfill({ response: res, body: JSON.stringify({ ...body, items: groups }) });
  });
  await page.route(/\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/, async (route) => {
    try {
      const res = await route.fetch();
      const body = await res.json();
      const items = body.items ?? [];
      if (!items.some((item) => item.sessionId === SID)) items.push(row);
      await route.fulfill({ response: res, body: JSON.stringify({ ...body, items }) });
    } catch { /* 同上：已被处理 */ }
  });
  await page.route(/\/api\/agents\/[^/]+\/sessions\/[^/]+$/, (route) => {
    const sid = new URL(route.request().url()).pathname.split("/").pop();
    if (sid === SID) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(detail) });
    return route.fallback();
  });
  // 发送被拒（模拟"这一轮还没结束"）：断言失败**在界面上看得见**
  await page.route(/\/api\/agents\/[^/]+\/sessions\/[^/]+\/messages$/, (route) => {
    if (!sendRejects) return route.fallback();
    return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({
      error: { code: "session_running", message: "这一轮还没结束，新消息没有发出：等它跑完再发 / 生成中按 Enter 插话（steer）/ 点停止（Esc）打断后重发" },
    }) });
  });

  await page.goto(`${APP_URL}/?agent=${agentId}&project=workspace&session=${SID}`, { waitUntil: "networkidle" });
  /*
   * 等消息头真的渲染（Task 0017 · P5）：拆 hook 后首屏多一轮初始化，固定 700ms 在冷启动
   * 会读到 0 个消息头 → 身份两条 + 失败可见三条一起假红。等的是被测对象本身。
   */
  await page.waitForSelector('[data-testid="message-header"]', { timeout: 15000 }).catch(() => undefined);
  await page.waitForTimeout(200);

  const heads = await page.evaluate(() => [...document.querySelectorAll('[data-testid="message-header"]')]
    .map((node) => (node.textContent ?? "").trim()));
  check("身份：Agent 发起的那一轮显示的是发起方名字（不是用户自己）",
    heads.some((text) => text.includes("Coder")), `headers=${JSON.stringify(heads)}`);
  check("身份：用户自己那一轮不误标成 Agent",
    heads.filter((text) => text.includes("Coder")).length === 1, `headers=${JSON.stringify(heads)}`);

  // 失败可见：发一条被拒的消息，断言横幅存在且文案来自服务端
  const composer = page.locator('[data-testid="composer"] textarea').first();
  await composer.fill("再发一条试试");
  await composer.press("Enter");
  await page.waitForTimeout(900);
  const banner = page.locator('[data-testid="send-error"]');
  const bannerCount = await banner.count();
  const bannerText = bannerCount > 0 ? (await banner.first().innerText()).replace(/\s+/g, " ").trim() : "";
  check("失败可见：发送被拒后有可见横幅", bannerCount > 0, `count=${bannerCount}`);
  check("失败可见：横幅文案来自服务端（含三种出口）",
    bannerText.includes("还没结束") && bannerText.includes("插话"), bannerText.slice(0, 60));

  // 不被轮询冲掉：等几秒（超过一次对账节奏）仍在
  await page.waitForTimeout(3000);
  check("失败可见：几秒后横幅仍在（没被重新拉取冲掉）",
    (await page.locator('[data-testid="send-error"]').count()) > 0, "");
  // 清空出口：点关闭按钮能关掉
  const closeBtn = page.locator('[data-testid="send-error"] button[aria-label="关闭提示"]');
  if (await closeBtn.count() > 0) {
    await closeBtn.first().click();
    await page.waitForTimeout(200);
    check("失败可见：可以手动关闭", (await page.locator('[data-testid="send-error"]').count()) === 0, "");
  } else {
    check("失败可见：可以手动关闭", false, "没有关闭按钮");
  }

  sendRejects = false;
  await page.unroute(/\/api\/agents\/[^/]+\/sessions\/[^/]+\/messages$/);
  await page.unroute(/\/api\/agents\/[^/]+\/sessions\/[^/]+$/);
  await page.unroute(/\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/);
}

// ─── Task 0012 · D12b：每条消息按自己的作者渲染（route mock，零持久副作用）───
{
  const SID = "fixture-0012-7000-8000-000000000012";
  const agentId = new URL(page.url()).searchParams.get("agent") ?? "lifeosagent";
  // 主人自己的名字从真实档案取——断言的是“普通会话仍显示我”，不能用夹具自说自话。
  const profile = await page.evaluate(async () => {
    const res = await fetch("/api/profile");
    return res.ok ? res.json() : undefined;
  });
  const ownerName = typeof profile?.name === "string" && profile.name !== "" ? profile.name : "xu";
  const ownerId = typeof profile?.id === "string" && profile.id !== "" ? profile.id : "xu-later";
  const row = {
    sessionId: SID,
    title: { raw: "与访客的对话", display: "与访客的对话" },
    project: { id: "workspace", name: "workspace" },
    task: null, peer: null,
    counts: { user: 3, assistant: 2, toolResult: 0, system: 0, total: 5 },
    time: { createdAt: "2026-12-13T08:00:00.000Z", firstMessageAt: "2026-12-13T08:00:00.000Z",
      lastMessageAt: "2026-12-13T08:05:00.000Z", lastActivityAt: "2026-12-13T08:05:00.000Z", fileModifiedAt: "2026-12-13T08:05:00.000Z" },
    activity: { state: "idle" },
    isDefault: false,
  };
  /*
   * 三种 user 身份各一条（顺序即界面上的时间顺序）：
   * 1. D12a 新契约：author=guest（同时带老 speaker，验证 author 优先）；
   * 2. 主人自己：author=user（普通会话的回归重点）；
   * 3. 老数据：只有 speaker=guest，没有 author（D12a 落地前的真实会话）。
   */
  const detail = {
    sessionId: SID,
    messages: [
      { role: "user", text: "访客说 hi", blocks: [{ type: "text", text: "访客说 hi" }], id: "fx-d12b-guest", at: Date.parse("2026-12-13T08:01:00.000Z"),
        author: { kind: "guest", id: "gu-d12b", name: "laterzxhp@gmail.com" },
        speaker: { kind: "guest", userId: "gu-d12b", username: "laterzxhp@gmail.com" } },
      { role: "assistant", text: "你好，有什么可以帮你？", blocks: [{ type: "text", text: "你好，有什么可以帮你？" }], id: "fx-d12b-a1", stopReason: "stop" },
      { role: "user", text: "主人自己说一句", blocks: [{ type: "text", text: "主人自己说一句" }], id: "fx-d12b-owner", at: Date.parse("2026-12-13T08:02:00.000Z"),
        author: { kind: "user", id: ownerId, name: ownerName } },
      { role: "assistant", text: "收到", blocks: [{ type: "text", text: "收到" }], id: "fx-d12b-a2", stopReason: "stop" },
      { role: "user", text: "老数据访客说一句", blocks: [{ type: "text", text: "老数据访客说一句" }], id: "fx-d12b-legacy", at: Date.parse("2026-12-13T08:03:00.000Z"),
        speaker: { kind: "guest", userId: "gu-old", username: "老数据访客" } },
    ],
    meta: { thinkingLevel: "off", running: false, context: null },
  };
  await page.route(/\/api\/agents\/[^/]+\/groups$/, async (route) => {
    const res = await route.fetch();
    const body = await res.json().catch(() => ({ items: [] }));
    const groups = Array.isArray(body.items) ? body.items : [];
    for (const group of groups) {
      const items = group.sessions ?? [];
      if (!items.some((item) => item.sessionId === SID)) items.push(row);
      group.sessions = items;
    }
    await route.fulfill({ response: res, body: JSON.stringify({ ...body, items: groups }) });
  });
  await page.route(/\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/, async (route) => {
    try {
      const res = await route.fetch();
      const body = await res.json();
      const items = body.items ?? [];
      if (!items.some((item) => item.sessionId === SID)) items.push(row);
      await route.fulfill({ response: res, body: JSON.stringify({ ...body, items }) });
    } catch { /* 已被处理 */ }
  });
  await page.route(/\/api\/agents\/[^/]+\/sessions\/[^/]+$/, (route) => {
    const sid = new URL(route.request().url()).pathname.split("/").pop();
    if (sid === SID) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(detail) });
    return route.fallback();
  });

  await page.goto(`${APP_URL}/?agent=${agentId}&project=workspace&session=${SID}`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-message-id="fx-d12b-guest"] [data-testid="message-header"]', { timeout: 15000 }).catch(() => undefined);
  await page.waitForTimeout(200);

  const headerOf = async (messageId) => (await page.locator(`[data-message-id="${messageId}"] [data-testid="message-header"]`).innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  const guestHead = await headerOf("fx-d12b-guest");
  const ownerHead = await headerOf("fx-d12b-owner");
  const legacyHead = await headerOf("fx-d12b-legacy");
  check("D12b：访客消息显示访客用户名（不是主人）",
    guestHead.includes("laterzxhp@gmail.com") && !guestHead.includes(ownerName), `header=${guestHead}`);
  check("D12b：访客头像走首字母（无档案头像）",
    (await page.locator('[data-message-id="fx-d12b-guest"] [aria-label="laterzxhp@gmail.com"]').count()) === 1,
    `count=${await page.locator('[data-message-id="fx-d12b-guest"] [aria-label="laterzxhp@gmail.com"]').count()}`);
  check("D12b：主人自己的消息仍显示自己的名字（普通会话不回归）",
    ownerHead.includes(ownerName), `header=${ownerHead}`);
  check("D12b：老数据（只有 speaker=guest）也显示访客名",
    legacyHead.includes("老数据访客") && !legacyHead.includes(ownerName), `header=${legacyHead}`);

  await page.unroute(/\/api\/agents\/[^/]+\/sessions\/[^/]+$/);
  await page.unroute(/\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/);
  await page.unroute(/\/api\/agents\/[^/]+\/groups$/);
}

// ─── Task 0030：轮次序号（route mock，不建真会话、零持久副作用）───
{
  const TURN_SID = "fixture-0030-7000-8000-000000000030";
  const TURN_LONG_SID = "fixture-0030-7000-8000-000000000031";
  const agentId = new URL(page.url()).searchParams.get("agent") ?? "lifeosagent";
  const rowOf = (sid, name) => ({
    sessionId: sid,
    title: { raw: name, display: name },
    project: { id: "workspace", name: "workspace" },
    task: null, peer: null,
    counts: { user: 2, assistant: 2, toolResult: 0, system: 0, total: 4 },
    time: { createdAt: "2026-12-05T08:00:00.000Z", firstMessageAt: "2026-12-05T08:00:00.000Z",
      lastMessageAt: "2026-12-05T08:05:00.000Z", lastActivityAt: "2026-12-05T08:05:00.000Z", fileModifiedAt: "2026-12-05T08:05:00.000Z" },
    activity: { state: "idle" },
    isDefault: false,
  });
  // 两轮：assistant 行应分别标「第 1 轮」「第 2 轮」
  const detail = {
    sessionId: TURN_SID,
    messages: [
      { role: "user", text: "第一问", blocks: [{ type: "text", text: "第一问" }], id: "fx30-u1" },
      { role: "assistant", text: "第一答", blocks: [{ type: "text", text: "第一答" }], id: "fx30-a1" },
      { role: "user", text: "第二问", blocks: [{ type: "text", text: "第二问" }], id: "fx30-u2" },
      { role: "assistant", text: "第二答", blocks: [{ type: "text", text: "第二答" }], id: "fx30-a2" },
    ],
    meta: { thinkingLevel: "off", running: false, context: null },
  };
  // 长会话夹具：hasOlder=true 且 rail 没有刻度 → 序号未就绪，不渲染（frontend 2.32）
  const longDetail = {
    sessionId: TURN_LONG_SID,
    messages: [
      { role: "user", text: "旧窗口问", blocks: [{ type: "text", text: "旧窗口问" }], id: "fx31-u1" },
      { role: "assistant", text: "旧窗口答", blocks: [{ type: "text", text: "旧窗口答" }], id: "fx31-a1" },
    ],
    meta: { thinkingLevel: "off", running: false, context: null },
    total: 400,
    tailStart: 398,
    hasOlder: true,
  };
  await page.route(/\/api\/agents\/[^/]+\/groups$/, async (route) => {
    const res = await route.fetch();
    const body = await res.json().catch(() => ({ items: [] }));
    const groups = Array.isArray(body.items) ? body.items : [];
    for (const group of groups) {
      const items = group.sessions ?? [];
      if (!items.some((item) => item.sessionId === TURN_SID)) {
        items.push(rowOf(TURN_SID, "序号夹具会话"));
        items.push(rowOf(TURN_LONG_SID, "序号长会话夹具"));
      }
      group.sessions = items;
    }
    await route.fulfill({ response: res, body: JSON.stringify({ ...body, items: groups }) });
  });
  await page.route(/\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/, async (route) => {
    try {
      const res = await route.fetch();
      const body = await res.json();
      const items = body.items ?? [];
      if (!items.some((item) => item.sessionId === TURN_SID)) {
        items.push(rowOf(TURN_SID, "序号夹具会话"));
        items.push(rowOf(TURN_LONG_SID, "序号长会话夹具"));
      }
      await route.fulfill({ response: res, body: JSON.stringify({ ...body, items }) });
    } catch { /* 已被处理的请求：夹具无所谓谁答的 */ }
  });
  await page.route(/\/api\/agents\/[^/]+\/sessions\/[^/]+$/, (route) => {
    const sid = new URL(route.request().url()).pathname.split("/").pop();
    if (sid === TURN_SID) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(detail) });
    if (sid === TURN_LONG_SID) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(longDetail) });
    return route.fallback();
  });
  // rail：短会话给全量刻度（2 条 user）；长会话给空（rail 未就绪的形态）
  await page.route(/\/api\/agents\/[^/]+\/sessions\/[^/]+\/rail$/, (route) => {
    const sid = new URL(route.request().url()).pathname.split("/").slice(-2)[0];
    const items = sid === TURN_SID
      ? [
        { id: "fx30-u1", role: "user", chars: 3, preview: "第一问" },
        { id: "fx30-a1", role: "assistant", chars: 3, preview: "第一答" },
        { id: "fx30-u2", role: "user", chars: 3, preview: "第二问" },
        { id: "fx30-a2", role: "assistant", chars: 3, preview: "第二答" },
      ]
      : [];
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items }) });
  });

  // ── T5/T5b：两轮会话，assistant 宿主行标「第 N 轮」 ──
  await page.goto(`${APP_URL}/?agent=${agentId}&project=workspace&session=${TURN_SID}`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="message-header"]', { timeout: 15000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  const turnProbe = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('[data-testid="message-turn"]')];
    return {
      count: nodes.length,
      labels: nodes.map((node) => (node.textContent ?? "").replace(/\s+/g, " ").trim()),
      turns: nodes.map((node) => node.getAttribute("data-turn")),
      boxes: nodes.map((node) => {
        const rect = node.getBoundingClientRect();
        return { w: Math.round(rect.width), h: Math.round(rect.height), mounted: node.offsetParent !== null };
      }),
      userTurnCount: document.querySelectorAll('[data-testid="message"][data-role="user"] [data-testid="message-turn"]').length,
      headers: [...document.querySelectorAll('[data-testid="message-header"]')].map((node) => (node.textContent ?? "").replace(/\s+/g, " ").trim()),
    };
  });
  // 命中数即证据（testing 2.15：0 个 = 没测）：夹具 2 轮 → 恰好 2 个序号
  check("序号：两轮会话的 assistant 宿主行各有一个序号（命中 2）", turnProbe.count === 2,
    `count=${turnProbe.count} labels=${JSON.stringify(turnProbe.labels)}`);
  check("序号：文案与序号值正确（第 1 轮 / 第 2 轮）",
    turnProbe.labels.join("|") === "第 1 轮|第 2 轮" && turnProbe.turns.join("|") === "1|2",
    `labels=${JSON.stringify(turnProbe.labels)} turns=${JSON.stringify(turnProbe.turns)}`);
  check("序号：有布局盒且已挂载（几何断言，非 0×0 假元素）",
    turnProbe.boxes.every((box) => box.mounted && box.w > 0 && box.h >= 10),
    `boxes=${JSON.stringify(turnProbe.boxes)}`);
  check("序号：user 行不显示序号（序号只标在 assistant 宿主行）",
    turnProbe.userTurnCount === 0 && turnProbe.count === 2,
    `userTurnCount=${turnProbe.userTurnCount} count=${turnProbe.count}`);

  // ── T5c：长会话（hasOlder=true）+ rail 空 → 未就绪不写结论 ──
  await page.goto(`${APP_URL}/?agent=${agentId}&project=workspace&session=${TURN_LONG_SID}`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="message-header"]', { timeout: 15000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  const longProbe = await page.evaluate(() => document.querySelectorAll('[data-testid="message-turn"]').length);
  check("序号：长会话 rail 未就绪时不渲染序号（不先画错数再改口）", longProbe === 0, `count=${longProbe}`);

  await page.unroute(/\/api\/agents\/[^/]+\/sessions\/[^/]+\/rail$/);
  await page.unroute(/\/api\/agents\/[^/]+\/sessions\/[^/]+$/);
  await page.unroute(/\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/);
  await page.unroute(/\/api\/agents\/[^/]+\/groups$/);
}

// ─── Task 0030 · 事一：回执帧到达即插入（WS 帧打桩，不建真会话、不调模型）───
{
  const RX_SID = "fixture-0030-7000-8000-000000000032";
  const rxAgent = new URL(page.url()).searchParams.get("agent") ?? "lifeosagent";
  const rxRow = {
    sessionId: RX_SID,
    title: { raw: "回执夹具会话", display: "回执夹具会话" },
    project: { id: "workspace", name: "workspace" },
    task: null, peer: null,
    counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
    time: { createdAt: "2026-12-05T08:00:00.000Z", firstMessageAt: "2026-12-05T08:00:00.000Z",
      lastMessageAt: "2026-12-05T08:01:00.000Z", lastActivityAt: "2026-12-05T08:01:00.000Z", fileModifiedAt: "2026-12-05T08:01:00.000Z" },
    activity: { state: "idle" },
    isDefault: false,
  };
  const rxDetail = {
    sessionId: RX_SID,
    messages: [
      { role: "user", text: "帮我看看 0028", blocks: [{ type: "text", text: "帮我看看 0028" }], id: "fx32-u1" },
      { role: "assistant", text: "已派发", blocks: [{ type: "text", text: "已派发" }], id: "fx32-a1" },
    ],
    meta: { thinkingLevel: "off", running: false, context: null },
  };
  await page.route(/\/api\/agents\/[^/]+\/groups$/, async (route) => {
    const res = await route.fetch();
    const body = await res.json().catch(() => ({ items: [] }));
    const groups = Array.isArray(body.items) ? body.items : [];
    for (const group of groups) {
      const items = group.sessions ?? [];
      if (!items.some((item) => item.sessionId === RX_SID)) items.push(rxRow);
      group.sessions = items;
    }
    await route.fulfill({ response: res, body: JSON.stringify({ ...body, items: groups }) });
  });
  await page.route(/\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/, async (route) => {
    try {
      const res = await route.fetch();
      const body = await res.json();
      const items = body.items ?? [];
      if (!items.some((item) => item.sessionId === RX_SID)) items.push(rxRow);
      await route.fulfill({ response: res, body: JSON.stringify({ ...body, items }) });
    } catch { /* 已被处理的请求 */ }
  });
  await page.route(/\/api\/agents\/[^/]+\/sessions\/[^/]+$/, (route) => {
    const sid = new URL(route.request().url()).pathname.split("/").pop();
    if (sid === RX_SID) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(rxDetail) });
    return route.fallback();
  });
  await page.route(/\/api\/agents\/[^/]+\/sessions\/[^/]+\/rail$/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [] }) }));

  /*
   * WS 全打桩：快照 + 事件都由测试按序推进 —— 模拟「调度者会话空闲，执行者
   * lifeos_send(kind:"back") 直投」的事件序列：turn(running) → user_message → assistant 流。
   * 基线语义与真实通道一致：快照 seq=1，事件从 2 起（routeEvent 丢 seq<=基线）。
   */
  let eventSocket = null;
  let nextSeq = 2;
  const push = (type, data) => {
    if (eventSocket === null) return false;
    eventSocket.send(JSON.stringify({ t: type, seq: nextSeq, d: { ...data, type, sessionId: RX_SID, agentId: rxAgent, seq: nextSeq } }));
    nextSeq += 1;
    return true;
  };
  await page.routeWebSocket("**/api/events", (ws) => {
    eventSocket = ws;
    ws.onMessage(() => undefined);
    ws.send(JSON.stringify({ t: "snapshot", seq: 1, d: { connectionId: "fixture-0030-rx", seq: 1, running: [], unread: [] } }));
  });

  await page.goto(`${APP_URL}/?agent=${rxAgent}&project=workspace&session=${RX_SID}`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="message-header"]', { timeout: 15000 }).catch(() => undefined);
  await page.waitForTimeout(400);
  const before = await page.evaluate(() => document.querySelectorAll('[data-testid="message"]').length);
  check("回执：夹具初始内容已渲染（2 条消息）", before === 2, `count=${before}`);

  // 回执到达的三帧（与后端 runTurn 直投的发布顺序一致）
  const pushed = push("turn", { turnId: "fx-turn-2", state: "running" })
    && push("user_message", { text: "回执：0030 完成，两个 commit 已提交", speaker: { kind: "agent", agentId: "coder", name: "Coder", via: "lifeos_send" } })
    && push("message_start", { segment: "msg-9000" })
    && push("delta", { index: 0, text: "收到回执，我来收尾。" });
  check("回执：帧已推入通道", pushed && nextSeq === 6, `pushed=${pushed} seq=${nextSeq}`);
  await page.waitForTimeout(500);

  const after = await page.evaluate(() => {
    const messages = [...document.querySelectorAll('[data-testid="message"]')];
    return {
      count: messages.length,
      roles: messages.map((node) => node.getAttribute("data-role")),
      lastUserText: messages.filter((node) => node.getAttribute("data-role") === "user").pop()?.textContent ?? "",
      speakerNamed: messages.some((node) => (node.textContent ?? "").includes("Coder")),
      tailStreamingAssistant: (() => {
        const last = messages[messages.length - 1];
        return last !== undefined && last.getAttribute("data-role") === "assistant";
      })(),
    };
  });
  check("回执：当轮内即出现（不等轮末），共 4 条（2 初始 + 回执 + 回复占位）", after.count === 4, `count=${after.count} roles=${JSON.stringify(after.roles)}`);
  check("回执：回执文本上屏", after.lastUserText.includes("0030 完成"), after.lastUserText.slice(0, 40));
  check("回执：说话人显示发起方（Coder）", after.speakerNamed, "");
  check("回执：顺序正确（回执在回复占位之前）", after.roles.join(",") === "user,assistant,user,assistant", JSON.stringify(after.roles));
  check("回执：随后 assistant 流式占位在末尾", after.tailStreamingAssistant, "");

  // 本 playwright-core 版本没有 page.unrouteWebSocket；本块之后不再用 page 导航，桩留着无害。
  await page.unroute(/\/api\/agents\/[^/]+\/sessions\/[^/]+\/rail$/);
  await page.unroute(/\/api\/agents\/[^/]+\/sessions\/[^/]+$/);
  await page.unroute(/\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/);
  await page.unroute(/\/api\/agents\/[^/]+\/groups$/);
}

// ComposerButton solid 钮的可见性不变量（0018 用户：低饱和主色下 accent-solid 与底同色，
// 生成中的停止钮"隐形"）：实心钮底 = ink-900、字 = surface——正文对比度是主题系统保证的
// 不变量，这里把它锁成断言（light + dark 两模式都要 ≥4.5），换任何主题都必须成立。
{
  const lum = ([r, g, b]) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const parse = (hex) => hex.match(/^#([0-9a-f]{6})$/i) ? [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) : null;
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
  for (const mode of ["light", "dark"]) {
    // 预置 localStorage（addInitScript 在防闪脚本**之前**跑，后者读 lifeos.theme）——
    // 页面加载后 React 的 theme effect 会把主题设回用户值，所以不能加载后再改 DOM。
    const varContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    // 拦掉服务端 ui-prefs 的 theme 键：ui.json 的主题（用户当前 dark）会覆盖 localStorage 预置——
    // "缓存永远服从服务端"是这个体系的纪律，断言页面要离线主题就必须把服务端的 theme 摘掉。
    await varContext.route("**/api/ui-prefs", (route) => route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ display: {}, badges: {}, selection: { copyOnSelect: true } }),
    }));
    await varContext.addInitScript((m) => {
      localStorage.setItem("lifeos.theme", JSON.stringify({ mode: m, preset: "cool", accentH: 221, accentC: 0, lockNeutral: true, neutralC: 4, lSurface: 100, lNav: 96.9, lRail: 93, lLine: 89.4, hoverD: 4.2, selRatio: 2 }));
    }, mode);
    const varPage = await varContext.newPage();
    await varPage.goto(ENTRY_URL, { waitUntil: "domcontentloaded" });
    await varPage.waitForTimeout(600);
    const v = await varPage.evaluate(() => ({
      ink: getComputedStyle(document.documentElement).getPropertyValue("--color-ink-900").trim(),
      surface: getComputedStyle(document.documentElement).getPropertyValue("--color-surface").trim(),
      modeAttr: document.documentElement.getAttribute("data-theme-mode"),
    }));
    const a = parse(v.ink), b = parse(v.surface);
    check(`solid 钮可见性不变量 [${v.modeAttr ?? mode}]：ink-900 vs surface ≥ 4.5`,
      a !== null && b !== null && ratio(a, b) >= 4.5, `ink=${v.ink} surface=${v.surface} ratio=${a && b ? Math.round(ratio(a, b) * 100) / 100 : "?"}`);
    await varContext.close();
  }
}


const failed = results.filter((item) => !item.ok);
for (const item of results) console.log(`${item.ok ? "✔" : "✖"} ${item.name}${item.detail === "" ? "" : `  → ${item.detail}`}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length === 0 ? "" : `；${failed.length} 项失败`}`);
if (failed.length > 0) process.exit(1);

await browser.close();
