#!/usr/bin/env node
/**
 * 视觉矩阵（T2 · Task 0017 · P1.5 重定取景对象）。
 *
 * ## 为什么重写取景对象（2026-11-16，用户拍板方案 A）
 *
 * 旧版截的是**真实应用页面**（聊天、设置、空态、消息正文）：5 场景 × 2 模式 × 2 视口 = 24 张。
 * 问题三条，全部实测：
 *  ① 全是用户数据（28 条会话、14 个助手名、相对时间）→ 用户正常使用就漂 → 恒红；
 *     实测把 P1 的改动 `git stash` 掉再跑，仍然是 24 张里 22 张不一致
 *     —— 差异不是代码造成的，是基线本身过期。
 *  ② **hover 态 0 张**：而「悬停底裂成两块」正是 hover 态的形状缺陷，在矩阵里根本不可见。
 *  ③ **外部主题 0 张**：只设 `localStorage.theme = { mode }`，从不加载主题包；
 *     而「选中底变荧光绿 + 光环变灰泥」只在外部主题下出现。
 *
 * 参考两家做截图的共同做法：
 *  - **Rocket.Chat** 只截 Storybook 里的**孤立组件**（`packages/visual-regression/test/visualRegression.spec.ts:24-36`），
 *    568 张基线全部入 git，从不截带真实数据的应用页面；
 *  - **Mattermost** 只截 6 个**内容固定**的页面，并且用 `hideDynamicChannelsContent()`
 *    把时间/头像 `visibility:hidden` 藏掉（`lib/src/test_action.ts:8-20`）；`PW_SNAPSHOT_ENABLE` 默认 false。
 *
 * ## 现在截什么
 *
 * 截 `frontend/dev/design-system.html` 里的 `[data-shot-zone]` 取景框：
 * 全是**真实组件**（Row / SessionRow / GroupHeader / Button / Field…），零用户数据。
 * 带 `data-shot-hover` 的框先悬停再截，所以 hover 态终于进了矩阵。
 *
 * 维度：`取景框 × {内置浅色, 内置深色, Quiet Light, Monokai} × {1280}`
 *  —— 视口只留 1280：取景框宽度是固定的（`max-w-4xl` 内），1920 与 1280 截出来的组件完全一样，
 *     多一维只是多一倍人眼成本（Rocket.Chat 的视觉回归也只有 `desktop` 一个 project）。
 *
 * 用法：
 *   APP_URL=http://127.0.0.1:5192 node scripts/visual-matrix.mjs              # 比对
 *   APP_URL=... node scripts/visual-matrix.mjs --update                       # 更新基线（必须先人眼看报告）
 *   APP_URL=... node scripts/visual-matrix.mjs --report /tmp/report.html
 *
 * 基线目录：`frontend/test/visual-matrix/`（**入 Git**，换机器/换人首次跑也有效）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const BASELINE = join(ROOT, "frontend/test/visual-matrix");
// 截图目录可覆盖（沙箱形态：Agent 进程只被允许写会话 cwd 与 TMPDIR）。只影响产物落点，不改断言。
const SHOTS = process.env.VISUAL_SHOTS_DIR ?? join(ROOT, ".visual-matrix-shots");
/*
 * 产物目录必须自己建（Task 0023 · S1 第 4 块实测）：
 * `.visual-matrix-shots/` 在 .gitignore 里，**新工作区 / 干净环境从来没有这个目录** ——
 * 原来第一次 `writeFileSync(join(SHOTS, file))` 直接 ENOENT 崩溃，
 * 报错长得像"页面挂了"，实际是"工具没建自己的输出目录"。
 */
mkdirSync(SHOTS, { recursive: true });
const UPDATE = process.argv.includes("--update");
const REPORT = (() => {
  const index = process.argv.indexOf("--report");
  return index >= 0 ? process.argv[index + 1] : join(SHOTS, "report.html");
})();

// 仓库依赖优先（2026-12-09 起 playwright-core 在 devDependencies）；不再回退 Codex 缓存副本。
const CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(ROOT, "frontend/node_modules/playwright-core/index.js"),
  join(ROOT, "node_modules/playwright-core/index.js"),
].filter(Boolean);

let playwright;
for (const candidate of CANDIDATES) {
  if (!existsSync(candidate)) continue;
  const module = await import(candidate);
  playwright = module.default ?? module;
  break;
}
if (playwright === undefined) throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=...");

const { pixelDiff } = await import(join(ROOT, "frontend/test/png.mjs"));

/* ── 主题维（Task 0017 · P1.5）───────────────────────────────────────────
 * 四档：内置浅色 / 内置深色 / Quiet Light / Monokai。
 * 后两个是**外部主题包**——「选中底变荧光绿」只在它们下面出现，而旧矩阵从不加载主题包。
 * `theme` 值由样板间的 URL 参数消费（`/dev/design-system.html?mode=&theme=`）。
 */
const THEMES = [
  { id: "builtin-light", mode: "light", theme: "builtin" },
  { id: "builtin-dark", mode: "dark", theme: "builtin" },
  { id: "quiet-light", mode: "light", theme: "quiet-light" },
  { id: "monokai", mode: "dark", theme: "monokai" },
];

/*
 * 取景框（`[data-shot-zone]` 的 id）。**不在这里硬编码清单**——运行时从页面读，
 * 这样新增一个取景框不需要改脚本（少一处会漂的第二事实源）。
 */
const ZONES_FALLBACK = ["row-idle"];

const DEV_PAGE = `${APP_URL}/dev/design-system.html`;

const browser = await playwright.chromium.launch({
  headless: true,
  executablePath: playwright.chromium.executablePath(),
  // 与 ui-contract 同一套光栅化参数：字体渲染差异会让基线跨机器漂
  args: ["--no-proxy-server", "--font-render-hinting=none", "--disable-lcd-text"],
});

const results = [];
const FROZEN_TIME = new Date("2026-11-09T12:00:00+08:00");

for (const preset of THEMES) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 1400 }, deviceScaleFactor: 1 });
  // 冻结时钟：定点与相对时间文案不该让基线抖
  await page.clock.install({ time: FROZEN_TIME });
  await page.goto(`${DEV_PAGE}?mode=${preset.mode}&theme=${preset.theme}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(700);

  const zones = await page.evaluate(() => [...document.querySelectorAll("[data-shot-zone]")]
    .map((el) => ({ id: el.getAttribute("data-shot-zone"), hover: el.querySelector("[data-shot-hover]") !== null })));
  const list = zones.length === 0 ? ZONES_FALLBACK.map((id) => ({ id, hover: false })) : zones;

  /*
   * 守卫：确认 `data-visual-still` **真的**停掉了动画（Task 0006 · reviewer P1）。
   *
   * 为什么需要这条：开关本身很安静——CSS 被删掉、选择器写错、或组件换上内联 `style.animation`，
   * 截图仍然"看起来正常"，只是**偶发**差 0.07%。那种失效没有任何报错，
   * 所以这里正面断言一次：挂上属性后，页面里不得有任何元素还带着 animation / transition。
   * 这是门禁的活性，不是业务断言。
   */
  {
    const stilling = await page.evaluate(() => {
      document.documentElement.setAttribute("data-visual-still", "");
      const alive = [...document.querySelectorAll("*")].filter((el) => {
        const style = getComputedStyle(el);
        return style.animationName !== "none" || parseFloat(style.transitionDuration) > 0;
      });
      document.documentElement.removeAttribute("data-visual-still");
      return { alive: alive.length, sample: alive.slice(0, 3).map((el) => String(el.className).slice(0, 60)) };
    });
    if (stilling.alive > 0) {
      console.error(`✖ data-visual-still 没停住动画：仍有 ${stilling.alive} 个元素在动 ${JSON.stringify(stilling.sample)}`);
      process.exit(1);
    }
  }

  for (const zone of list) {
    /*
     * 先把取景框滚进视口，再取坐标（2026-12-07 · Task 0001）。
     *
     * 为什么必须滚：下面的裁剪用**页面坐标的整数 clip**，而 `page.screenshot({ clip })`
     * 的坐标是**视口坐标**（相对滚动位置）。先滚到固定位置，坐标才与「谁在跑这次」无关。
     *
     * 另外：不能为了拿到 `fullPage` 截图去改视口（那会让 `:hover` 失效 —— 实测 hover 帧
     * 的悬停底色 25339 px 全部变成普通底色，差异从「平移 1px 后 0.00%」变成 64%。
     */
    const locator = page.locator(`[data-shot-zone="${zone.id}"]`).first();
    await locator.scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);   // 滚动结束再量，否则 box 是滚动中的中间态
    if (zone.hover) {
      // 悬停取景框里的那一行（真实鼠标坐标：`:hover` 只在指针真的落在元素上时成立）
      const target = page.locator(`[data-shot-zone="${zone.id}"] [data-shot-hover]`).first();
      const box = await target.boundingBox();
      if (box !== null) await page.mouse.move(box.x + 24, box.y + box.height / 2, { steps: 4 });
      await page.waitForTimeout(360);   // 等 transition 结束（动作层 opacity 0→100）
    } else {
      await page.mouse.move(0, 0);
      await page.waitForTimeout(120);
    }
    /*
     * 确定性开关（Task 0006 · reviewer P1）：`animations: "disabled"` 只保证"无限动画被取消到初始帧"，
     * 不保证**取帧前的相位**与**字体是否就绪** —— 实测 `session-running/builtin-dark` 首跑差 0.07%
     * （呼吸环），第二次跑 0，正是这两个不确定性叠加。
     *
     * 顺序不能反：先等字体（字体换行会改布局），再挂 `data-visual-still`（index.css 里停掉全部
     * animation/transition），最后等**两帧**让新样式真正落到绘制上，然后才截图。
     * 注意这是"让门禁确定"，**不是**放宽容差：差异判定逻辑一行没动。
     */
    await page.evaluate(async () => {
      await document.fonts.ready;
      document.documentElement.setAttribute("data-visual-still", "");
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))));
    });
    const file = `${zone.id}-${preset.id}.png`;
    /*
     * 裁剪必须落在**整数像素**上（2026-12-07 · Task 0001 实测）。
     *
     * `locator.screenshot()` 用元素的 bounding box 裁剪，而取景框的 y 是**小数**
     * （实测 `676.046875`）——它来自标题行 `line-height: 22.95px`（`--text-title` 17px × 1.35），
     * 一路累积到取景框。Chromium 对小数边界取整的方向会随渲染而变：同一份代码两次跑，
     * 有时按 3168 裁、有时按 3169 裁，裁出来的内容整体差 1px（高度也会差 1px：48 vs 49）。
     *
     * 后果是门禁**恒红且与代码无关**：48 张里 48 张报差异，而把「本次」整体上移 1px 后
     * 与基线的差异是 **0.00%**（等于像素内容一模一样，只是裁剪原点差了一行）。
     * 这种红不能靠刷基线解决 —— 刷完下一次跑又会因取整方向相反而红。
     *
     * 修法：自己算 clip 的**整数**矩形。取整方向由我们决定，与 Chromium 的取整无关。
     * 不用 `fullPage: true`：它会让 `:hover` 失效（改动视口 → 指针不再落在元素上）。
     */
    const box = await locator.boundingBox();
    if (box === null) throw new Error(`取景框 ${zone.id} 没有几何盒（没渲染出来）`);
    const buffer = await page.screenshot({
      animations: "disabled", caret: "hide",
      clip: {
        x: Math.round(box.x), y: Math.round(box.y),
        width: Math.round(box.width), height: Math.round(box.height),
      },
    });
    writeFileSync(join(SHOTS, file), buffer);

    const basePath = join(BASELINE, file);
    if (UPDATE) {
      writeFileSync(basePath, buffer);
      results.push({ zone: zone.id, preset: preset.id, file, status: "updated" });
      continue;
    }
    /*
     * 缺基线 = **红**（不是"首次写入并报绿"）。
     * 旧版 `if (UPDATE || !existsSync(basePath)) { writeFileSync(...); status = "created" }`
     * 会让干净环境首次跑**全部通过**——等于没测（本仓已踩过一次，见 .gitignore 注释）。
     */
    if (!existsSync(basePath)) {
      results.push({ zone: zone.id, preset: preset.id, file, status: "missing" });
      continue;
    }
    const diff = pixelDiff(readFileSync(basePath), buffer);
    results.push({
      zone: zone.id, preset: preset.id, file,
      status: diff.ratio <= 0.0005 ? "same" : "diff",
      ratio: diff.ratio, maxDelta: diff.maxDelta,
    });
  }
  await page.close();
}

await browser.close();

/* ── 报告（人眼看的那一份）─────────────────────────────────────────────── */

const encode = (path) => (path !== "" && existsSync(path) ? readFileSync(path).toString("base64") : "");
const rows = results.map((item) => {
  const label = `${item.zone} · ${item.preset}`;
  const baseline = join(BASELINE, item.file);
  const current = join(SHOTS, item.file);
  const badge = item.status === "same" ? "✔ 一致"
    : item.status === "diff" ? `✖ 差异 ${(item.ratio * 100).toFixed(2)}%`
      : item.status === "missing" ? "！缺基线"
        : item.status === "updated" ? "↻ 已更新" : item.status;
  const color = item.status === "diff" || item.status === "missing" ? "#c0392b" : item.status === "same" ? "#1e8449" : "#7f8c8d";
  const imgs = item.status === "diff" || item.status === "same"
    ? `<img src="data:image/png;base64,${encode(baseline)}" height="90"><img src="data:image/png;base64,${encode(current)}" height="90">`
    : "";
  return `<tr><td>${label}</td><td style="color:${color};white-space:nowrap">${badge}</td><td>${imgs}</td></tr>`;
}).join("\n");

mkdirSync(dirname(REPORT), { recursive: true });
writeFileSync(REPORT, `<!doctype html><meta charset="utf-8"><title>视觉矩阵报告 · 组件取景框</title>
<style>body{font:13px -apple-system,'PingFang SC';margin:24px;color:#222}table{border-collapse:collapse}
td,th{border:1px solid #ddd;padding:6px;vertical-align:top}img{border:1px solid #eee;margin-right:4px;background:#fff}</style>
<h1>视觉矩阵报告（组件取景框）</h1>
<p>取景对象：<code>frontend/dev/design-system.html</code> 的 <code>[data-shot-zone]</code>，全部是真实组件、零用户数据。
主题维：内置浅色 / 内置深色 / Quiet Light / Monokai。带 hover 的取景框先悬停再截。判定阈值 0.05%。</p>
<p>左图 = 基线，右图 = 本次。</p>
<table><tr><th>取景框 · 主题</th><th>结果</th><th>基线 / 本次</th></tr>${rows}</table>`);

const diffed = results.filter((item) => item.status === "diff");
const missing = results.filter((item) => item.status === "missing");
console.log(`视觉矩阵：${results.length} 张（${THEMES.length} 主题 × ${results.length / THEMES.length} 取景框）`);
console.log(`一致 ${results.filter((item) => item.status === "same").length} · 差异 ${diffed.length} · 缺基线 ${missing.length}${UPDATE ? " · 已更新基线" : ""}`);
for (const item of diffed) console.log(`  ✖ ${item.zone}/${item.preset}：差异 ${(item.ratio * 100).toFixed(2)}%（最大通道差 ${item.maxDelta}）`);
for (const item of missing) console.log(`  ！ ${item.zone}/${item.preset}：缺基线（先 --update 并人眼确认后提交）`);
console.log(`报告：${REPORT}`);
if ((diffed.length > 0 || missing.length > 0) && !UPDATE) process.exit(1);
