#!/usr/bin/env node
/**
 * 懒加载契约（Task 0003 · P4）：重面板必须**不在首屏 chunk 里**，且各自有独立的动态 chunk。
 *
 * 为什么断言在产物上而不是源码上：
 * - 源码里写了 `lazy(() => import(...))` 不等于产物真拆开了——某个上层模块再 `import` 一次
 *   （或 `useAppearance` 那种 `typeof import()` 的 type query 被误写成值导入），rollup 就会
 *   把它并回首屏，而源码看起来完全正确。
 * - 判据用首屏 chunk 的 sourcemap `sources`：Vite 给每个 chunk 都出 hidden map（Task 0033），
 *   "这个源文件出现在哪个 chunk"是构建事实，不是猜测。
 *
 * 首屏清单与 `scripts/check-bundle-size.mjs` 同源：`index.html` 的 module script + modulepreload。
 *
 * 用法：node frontend/test/lazy-panels.mjs（需要先 pnpm build，与 check:size 同前提）
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const dist = join(root, "frontend/dist");
const assets = join(dist, "assets");

if (!existsSync(join(dist, "index.html")) || !existsSync(assets)) {
  console.error(`✗ 找不到构建产物：${dist}（先 pnpm build；本检查与 check:size 同前提）`);
  process.exit(1);
}

/** 首屏 JS：index.html 的 module script + 全部 modulepreload（与 check-bundle-size.mjs 同判据）。 */
function firstScreenUrls() {
  const html = readFileSync(join(dist, "index.html"), "utf8");
  const urls = new Set();
  for (const [tag] of html.matchAll(/<script\b[^>]*>/g)) {
    if (/\btype="module"/.test(tag)) {
      const src = /\bsrc="([^"]+)"/.exec(tag)?.[1];
      if (src !== undefined) urls.add(src);
    }
  }
  for (const [tag] of html.matchAll(/<link\b[^>]*>/g)) {
    if (/\brel="modulepreload"/.test(tag)) {
      const href = /\bhref="([^"]+)"/.exec(tag)?.[1];
      if (href !== undefined) urls.add(href);
    }
  }
  return [...urls];
}

/** chunk 的源文件集合（sourcemap 的 sources 相对 map 所在目录）。 */
function sourcesOf(jsPath) {
  const mapPath = `${jsPath}.map`;
  if (!existsSync(mapPath)) return { missing: true, sources: [] };
  const map = JSON.parse(readFileSync(mapPath, "utf8"));
  return { missing: false, sources: (map.sources ?? []).map((source) => resolve(dirname(jsPath), source)) };
}

const first = firstScreenUrls().map((url) => join(dist, url.replace(/^\//, "")));
const firstSources = new Set(first.flatMap((file) => sourcesOf(file).sources));

const dynamic = readdirSync(assets)
  .filter((name) => name.endsWith(".js"))
  .map((name) => join(assets, name))
  .filter((file) => !first.includes(file));
const dynamicSources = new Set(dynamic.flatMap((file) => sourcesOf(file).sources));

/** P4 延迟加载的面板（与 App.tsx 的 lazy 声明一一对应）。 */
const PANELS = [
  "views/ReviewPanel.tsx",
  "views/settings-surface.tsx",
  "views/workbench.tsx",
  "views/workbench-compose.tsx",
  "views/AgentConfig.tsx",
  "views/SessionHistory.tsx",
  "views/FilePanel.tsx",
  "views/FileTree.tsx",
  "views/DirectoryPicker.tsx",
  "views/PeerPanel.tsx",
  // R1 · F1/F2：房间列表与房间视图（视图被列表静态 import，同一 lazy chunk）
  "views/rooms-panel.tsx",
  "views/room-view.tsx",
  // Task 0013 首屏下沉-1：图片灯箱只在点击后挂载，不进首屏（触发器仍在首屏）
  "design/image-viewer-lightbox.tsx",
];
const sourceOf = (panel) => resolve(root, "frontend/src", panel);

/** P7：非默认两套图标集按需加载；默认 tabler 必须在首屏。 */
const LAZY_MODULES = [
  "design/icon-sets.lucide.generated.ts",
  "design/icon-sets.phosphor.generated.ts",
];
const EAGER_MODULES = ["design/icon-sets.tabler.generated.ts"];

const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
  if (!ok) failures.push(name);
};

check("首屏 chunk 有 sourcemap（判据可用）", first.every((file) => !sourcesOf(file).missing), `${first.length} 个首屏文件`);
for (const panel of PANELS) {
  const file = sourceOf(panel);
  check(`${panel} 不在首屏`, !firstSources.has(file));
  check(`${panel} 在动态 chunk`, dynamicSources.has(file));
}
for (const module of LAZY_MODULES) {
  const file = sourceOf(module);
  check(`${module} 不在首屏`, !firstSources.has(file));
  check(`${module} 在动态 chunk`, dynamicSources.has(file));
}
for (const module of EAGER_MODULES) {
  check(`${module} 在首屏（默认集）`, firstSources.has(sourceOf(module)));
}

/*
 * 结构断言（不靠浏览器）：每个 lazy 组件的**每一处 JSX 用法**都必须包在 `<LazyPanel>` 里。
 * 漏包时 React 会在渲染时抛 "A component suspended while rendering, but no fallback UI was specified"
 * —— 表现为点开面板白屏/崩页。这一条把该错误挡在提交前。
 */
const appPath = resolve(root, "frontend/src/App.tsx");
const app = ts.createSourceFile(appPath, readFileSync(appPath, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

const lazyNames = new Set();
const visitTop = (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined
    && ts.isCallExpression(node.initializer) && node.initializer.expression.getText(app) === "lazy") {
    lazyNames.add(node.name.text);
  }
  ts.forEachChild(node, visitTop);
};
visitTop(app);

const usages = new Map([...lazyNames].map((name) => [name, 0]));
const unwrapped = [];
function walkJsx(node, stack) {
  let next = stack;
  if (ts.isJsxElement(node)) {
    const tag = node.openingElement.tagName.getText(app);
    if (lazyNames.has(tag)) {
      usages.set(tag, (usages.get(tag) ?? 0) + 1);
      if (!stack.includes("LazyPanel")) unwrapped.push(`${tag}（App.tsx:${app.getLineAndCharacterOfPosition(node.getStart(app)).line + 1}）`);
    }
    next = [...stack, tag];
  } else if (ts.isJsxSelfClosingElement(node)) {
    const tag = node.tagName.getText(app);
    if (lazyNames.has(tag)) {
      usages.set(tag, (usages.get(tag) ?? 0) + 1);
      if (!stack.includes("LazyPanel")) unwrapped.push(`${tag}（App.tsx:${app.getLineAndCharacterOfPosition(node.getStart(app)).line + 1}）`);
    }
  }
  ts.forEachChild(node, (child) => walkJsx(child, next));
}
walkJsx(app, []);

check("App.tsx 声明了懒加载组件", lazyNames.size > 0, `${lazyNames.size} 个：${[...lazyNames].join(", ")}`);
for (const name of lazyNames) {
  check(`${name} 有 JSX 用法`, (usages.get(name) ?? 0) > 0);
}
check("所有懒加载用法都包在 LazyPanel 里", unwrapped.length === 0, unwrapped.join(", "));

if (failures.length > 0) {
  console.error(`懒加载契约失败 ${failures.length} 项：重面板被并回首屏，或 lazy 声明被移除`);
  process.exit(1);
}
console.log(`懒加载契约通过（${PANELS.length} 个面板 + ${LAZY_MODULES.length} 套非默认图标集都不在首屏；默认 tabler 在首屏）`);
