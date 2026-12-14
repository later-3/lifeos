#!/usr/bin/env node
/**
 * 首屏产物预算门禁（Task 0016 建立；Task 0003 · P5 改为「首屏实际字节」）。
 *
 * ## 为什么需要它
 *
 * 2026-11-16 实测（案例 C001）：0015 为了支持"三套图标集可切换"用了
 * `import * as Tabler/Lucide/Phosphor` + 动态索引，tree-shaking 失效，
 * **三个库整包进了首屏 8572 KB**（主 chunk 9.27 MB 的 ≈87%–92%），而我们只用 41 个语义名。
 *
 * 它通过了 1356 条单测、219 条 UI 契约、三类 lint —— **因为没有任何门禁看产物大小**。
 * 手机上的表现是"打开要等"（4G 无压缩时 45.8 s，CF brotli 后 9.6 s）。
 *
 * ## 判据为什么改（Task 0003）
 *
 * 旧判据是"assets 里最大的那个 .js"。vendor 分包之后这条失效了：入口不再是最大文件，
 * 而浏览器首屏实际要下载的是 **index.html 的 script + 全部 modulepreload**（entry + 静态依赖）。
 * 现在按这份清单求和，判据与线上实际一致；懒加载 chunk 不在清单里，不计入。
 *
 * ## 阈值从哪来（协议 §3.13：不自创数字）
 *
 * **首屏 gzip ≤ 230000 B**：
 * - 这是 feature 的**第二步目标**（2026-12-09 架构决定，替换原「≤200KB」；见 01-background「第二步目标」）。
 * - 实测（2026-12-09，P7 图标集延迟加载后）：entry + react + markdown = **215384 B（210.3 KiB）**
 *   （node gzip 默认档）；较第一步 243623 B 降 28239 B。
 * - 公网 Caddy 的 gzip 比本地 node gzip 高 4.2%（实测 320463 / 307540 = 1.042）：
 *   215384 × 1.042 ≈ **224.4 kB 公网**，在 230 kB 内（余量 2.4%）。
 * - 为什么不加 10%：230 kB 是已拍板的线上目标，215384 已是它的 93.6%，再加 10% 等于把门禁放到目标之外。
 * - 200KB 保留为后续可选目标（preact spike），不在本 Task；本门禁锁 230000 B。
 *
 * **SW 预缓存 ≤ 1 MiB（1048576 B），不得含 `.map`，且必须覆盖 index.html 引用的全部资源**：
 * - 1 MiB 是 feature 验收给定的上限；`.map` 是调试产物，浏览器正常不请求
 *   （Task 0003 P1 实测：收窄前 39 个文件 / 5.86 MiB，其中 17 个 `.map` / 4.70 MiB）。
 * - 第三项保证"断网能开壳"：首屏要下的 JS 不在预缓存里，离线时就只能白屏。
 *
 * ## 活性验证（规范 2.4：门禁要能证明自己活着）
 *
 * `--self-test` 用伪造输入跑四组判定（首屏超限 / 预缓存超限 / 预缓存含 map / 首屏 JS 不在预缓存），
 * **必须**各自报红；再跑一组真实量级的输入，**必须**不误红。
 *
 * 用法：
 *   node scripts/check-bundle-size.mjs             # 校验 dist 产物
 *   node scripts/check-bundle-size.mjs --self-test # 活性验证
 *   node scripts/check-bundle-size.mjs --dir <p>   # 换产物目录（默认 frontend/dist）
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { join } from "node:path";

/** 首屏 JS（script + modulepreload）的 gzip 合计上限；来源见头注。
 *  用**十进制字节**（与 feature 验收的 "KB" 同口径：旧包 320KB = 320463 B）。 */
const MAX_FIRST_SCREEN_GZIP = 230 * 1000;
/** SW 预缓存清单的体积上限（验收给定）。 */
const MAX_PRECACHE_BYTES = 1 * 1024 * 1024;

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(`--${name}`); return i === -1 ? undefined : argv[i + 1]; };

/**
 * 归一化 chunk hash（#126 · Task 0040）：入口 chunk 内嵌各 lazy chunk 的文件名
 * （如 rooms-panel-Ck9XDV3N.js），改任何 lazy chunk 内容 → 它的 hash 变 → 入口里那串字变
 * → gzip 字节数抖动 ±10 B，两次被误判为“首屏变大”。
 * gzip 前把「8 位 chunk hash + .js」（11 字符，如 Ck9XDV3N.js）替换成占位符 HASH00.js（9 字符）——
 * **不是等长替换**：每处净短 2 字符，但命中数在两次构建间不变（同一批 chunk 引用），偏移恒定，
 * 两次构建的剔除列相减时抵消——Δ 判断不受影响，只有绝对值整体平移；
 * 所以占位符无需凑等长（等长反而要造一个更不自然的 11 字符串）。预算判定仍用实际字节（本函数只服务诊断列）。
 */
function normalizedGzip(body) {
  return gzipSync(body.toString("utf8").replace(/[A-Za-z0-9_-]{8}\.js/g, "HASH00.js")).length;
}

/** `index.html` 引用的全部 `/assets/` 文件（首屏 JS + CSS）。 */
function htmlAssetRefs(distDir) {
  const htmlPath = join(distDir, "index.html");
  if (!existsSync(htmlPath)) return [];
  const html = readFileSync(htmlPath, "utf8");
  return [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]))];
}

/** `index.html` 里浏览器首屏会下载的 JS：module script + 全部 modulepreload。 */
function firstScreenOf(distDir) {
  const htmlPath = join(distDir, "index.html");
  if (!existsSync(htmlPath)) return null;
  const html = readFileSync(htmlPath, "utf8");
  const urls = new Set();
  for (const [tag] of html.matchAll(/<script\b[^>]*>/g)) {
    if (!/\btype="module"/.test(tag)) continue;
    const src = /\bsrc="([^"]+)"/.exec(tag)?.[1];
    if (src !== undefined) urls.add(src);
  }
  for (const [tag] of html.matchAll(/<link\b[^>]*>/g)) {
    if (!/\brel="modulepreload"/.test(tag)) continue;
    const href = /\bhref="([^"]+)"/.exec(tag)?.[1];
    if (href !== undefined) urls.add(href);
  }
  if (urls.size === 0) return null;
  return [...urls].map((url) => {
    const path = join(distDir, url.replace(/^\//, ""));
    if (!existsSync(path)) return { url, missing: true, raw: 0, gzip: 0, brotli: 0 };
    const body = readFileSync(path);
    return {
      url,
      missing: false,
      raw: body.length,
      gzip: gzipSync(body).length,
      gzipNorm: normalizedGzip(body),
      brotli: brotliCompressSync(body, { params: [zlibConstants.BROTLI_PARAM_QUALITY, 5] }).length,
    };
  });
}

/** `sw.js` 的预缓存清单（构建期注入的 JSON 数组）。 */
function precacheOf(distDir) {
  const swPath = join(distDir, "sw.js");
  if (!existsSync(swPath)) return null;
  const sw = readFileSync(swPath, "utf8");
  const m = /const PRECACHE = (\[[^\]]*\]);/.exec(sw);
  if (m === null) return null;
  const urls = JSON.parse(m[1]);
  const files = urls.map((url) => {
    // "/" 在磁盘上就是 index.html（SW 在 install 时 fetch 的是服务器响应）
    const path = join(distDir, url === "/" ? "index.html" : url.replace(/^\//, ""));
    return { url, size: existsSync(path) ? statSync(path).size : 0 };
  });
  return { urls, files, total: files.reduce((sum, file) => sum + file.size, 0) };
}

/** 判定首屏 + 预缓存是否超预算。返回失败原因数组（空 = 通过）。 */
function violationsOf({ firstScreenGzip, precacheTotal, precacheUrls, firstScreenUrls = [] }) {
  const bad = [];
  if (firstScreenGzip > MAX_FIRST_SCREEN_GZIP) {
    bad.push(`首屏 JS gzip ${firstScreenGzip} B > 上限 ${MAX_FIRST_SCREEN_GZIP} B（公网约 ×1.042）`);
  }
  if (precacheTotal > MAX_PRECACHE_BYTES) {
    bad.push(`SW 预缓存 ${(precacheTotal / 1048576).toFixed(2)} MiB > 上限 1 MiB`);
  }
  const maps = precacheUrls.filter((url) => url.endsWith(".map"));
  if (maps.length > 0) {
    bad.push(`SW 预缓存包含 ${maps.length} 个 sourcemap（调试产物不得预缓存）`);
  }
  /* 离线壳：index.html 引用的全部 /assets/（首屏 JS + CSS）必须在预缓存里，否则断网时壳起不来/无样式。 */
  const missing = firstScreenUrls.filter((url) => !precacheUrls.includes(url));
  if (missing.length > 0) {
    bad.push(`index.html 引用的资源不在 SW 预缓存：${missing.join(", ")}（断网时壳起不来）`);
  }
  return bad;
}

if (argv.includes("--self-test")) {
  const cases = [
    // [说明, 输入, 期望是否红]
    ["首屏 gzip 超限", { firstScreenGzip: 240000, precacheTotal: 800 * 1024, precacheUrls: ["/", "/assets/a.js"] }, true],
    ["预缓存超限", { firstScreenGzip: 240000, precacheTotal: 1.2 * 1024 * 1024, precacheUrls: ["/", "/assets/a.js"] }, true],
    ["预缓存含 .map", { firstScreenGzip: 240000, precacheTotal: 800 * 1024, precacheUrls: ["/", "/assets/a.js", "/assets/a.js.map"] }, true],
    ["首屏资源不在预缓存", { firstScreenGzip: 240000, precacheTotal: 800 * 1024, precacheUrls: ["/"], firstScreenUrls: ["/assets/a.js"] }, true],
    ["全部在预算内（P7 实测量级）", { firstScreenGzip: 215384, precacheTotal: 800 * 1024, precacheUrls: ["/", "/assets/a.js", "/assets/index.css"], firstScreenUrls: ["/assets/a.js"] }, false],
  ];
  for (const [label, input, shouldFail] of cases) {
    const failed = violationsOf(input).length > 0;
    if (failed !== shouldFail) {
      console.error(`✗ 活性验证失败：[${label}] 期望${shouldFail ? "红" : "绿"}，实际${failed ? "红" : "绿"}`);
      process.exit(1);
    }
  }
  console.log(`✓ 活性验证通过（${cases.length} 个用例：首屏超限 / 预缓存超限 / 预缓存含 map / 引用资源不在预缓存各自能红，实测量级不误红）`);
  process.exit(0);
}

const distDir = flag("dir") ?? "frontend/dist";
const first = firstScreenOf(distDir);
if (first === null) {
  console.error(`✗ 找不到首屏产物：${distDir}/index.html 或其中没有 module script（先 pnpm build）`);
  process.exit(1);
}
const missing = first.filter((file) => file.missing);
if (missing.length > 0) {
  console.error(`✗ index.html 引用了不存在的文件：${missing.map((file) => file.url).join(", ")}`);
  process.exit(1);
}

const precache = precacheOf(distDir);
if (precache === null) {
  console.error(`✗ 找不到 SW 预缓存清单：${distDir}/sw.js 里的 PRECACHE（先 pnpm build）`);
  process.exit(1);
}

const firstScreenGzip = first.reduce((sum, file) => sum + file.gzip, 0);
const firstScreenGzipNorm = first.reduce((sum, file) => sum + file.gzipNorm, 0);
const bad = violationsOf({
  firstScreenGzip,
  precacheTotal: precache.total,
  precacheUrls: precache.urls,
  firstScreenUrls: htmlAssetRefs(distDir),
});

console.log("首屏 JS（index.html 的 script + modulepreload）：");
for (const file of first) {
  console.log(`  ${(file.raw / 1024).toFixed(0).padStart(5)} KiB raw  ${(file.gzip / 1024).toFixed(1).padStart(6)} KiB gzip  ${(file.brotli / 1024).toFixed(1).padStart(6)} KiB br  ${file.url}`);
}
console.log(`  合计（实际） ${firstScreenGzip} B = ${(firstScreenGzip / 1024).toFixed(1)} KiB gzip（预算按这列；上限 ${MAX_FIRST_SCREEN_GZIP} B；公网 Caddy 实测 ×1.042）`);
console.log(`  合计（剔除 hash） ${firstScreenGzipNorm} B —— 诊断列：chunk-hash 归一化后；两次构建对比看这列（hash 抖动已吸收）`);
console.log(`SW 预缓存 ${precache.urls.length} 个文件 / ${(precache.total / 1048576).toFixed(2)} MiB（上限 1 MiB，.map ${precache.urls.filter((url) => url.endsWith(".map")).length} 个）`);

if (bad.length > 0) {
  console.error("✗ 产物超预算：");
  for (const reason of bad) console.error(`   ${reason}`);
  console.error("   阈值来源见本脚本头注（feature 验收 + 实测）。");
  console.error("   常见原因：新增了图标库/大依赖的命名空间导入，或把懒加载面板改回了静态 import。");
  process.exit(1);
}

console.log("✓ 首屏字节与 SW 预缓存都在预算内");
