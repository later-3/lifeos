#!/usr/bin/env node
/**
 * PWA 更新策略契约（Task 0004 · P3；02-design §3）。
 *
 * 锁住 2026-12-09 拍板的策略：**静默更新 + navigate network-first**。
 *   · 静默：SW 装好就 `skipWaiting()` + `clients.claim()`，新壳在**下次冷启动/刷新**生效；
 *     应用侧**不得**监听 `controllerchange` 自动 reload，也不得弹"有新版本，刷新"的提示条
 *     （用户明确要"别打扰我"，多一个提示条就是没执行这个决定）。
 *   · network-first：navigate 请求**先**走网络，断线才回缓存。倒过来（cache-first）会让人
 *     永远停在旧 index.html —— 因为 index.html 的 URL 从不带 hash，"缓存优先"等于"永不更新"。
 *
 * ## 为什么是静态契约
 *
 * 这三件事的失效都是**静默**的：自动 reload 只在真有新构建时才触发；cache-first 只在
 * "发布后用户不刷新"时表现出来。等真机发现时，问题已经在用户手机上了。
 * 静态断言在 CI 里每次都能跑，代价是毫秒级。
 *
 * ## 活性（`--self-test`）
 *
 * 用三份**故意改坏**的源码跑同一批判据，要求各自报红：
 * ① 删掉 `skipWaiting()`；② 把 navigate 改成 cache-first；③ 加一个 controllerchange 自动 reload。
 * 任何一条在改坏后仍然绿，说明判据没咬住（testing.md 2.4）。
 *
 * 用法：
 *   node frontend/test/pwa-update.mjs              # 契约（CI 用）
 *   node frontend/test/pwa-update.mjs --self-test  # 活性验证
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const SW_PATH = join(root, "frontend/public/sw.js");
const SRC_DIR = join(root, "frontend/src");
const failures = [];

const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
  if (!ok) failures.push(name);
};

/** 去掉注释：注释里提到 `controllerchange` / "新版本" 是文档，不是行为（App.tsx 里就有这种注释）。 */
export function stripComments(text) {
  let out = "";
  let state = "code";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") { state = "line"; i += 1; continue; }
      if (ch === "/" && next === "*") { state = "block"; i += 1; continue; }
      if (ch === '"' || ch === "'" || ch === "`") { state = ch; }
      out += ch;
      continue;
    }
    if (state === "line") { if (ch === "\n") { state = "code"; out += ch; } continue; }
    if (state === "block") { if (ch === "*" && next === "/") { state = "code"; i += 1; } continue; }
    // 字符串里：原样保留，遇到同种引号（未转义）回代码态
    out += ch;
    if (ch === "\\") { out += next ?? ""; i += 1; continue; }
    if (ch === state) state = "code";
  }
  return out;
}

/** 取出 `marker` 之后第一个 `{ … }` 块（按花括号配对；本仓库的 sw.js 是手写 JS，不需要完整解析器）。 */
export function blockAfter(text, marker) {
  const at = text.indexOf(marker);
  if (at === -1) return undefined;
  const open = text.indexOf("{", at);
  if (open === -1) return undefined;
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return undefined;
}

/** sw.js 的三条：装好即生效、导航 network-first、网络失败才回缓存。 */
export function swChecks(text) {
  const navigate = blockAfter(text, 'if (request.mode === "navigate")');
  const network = navigate?.indexOf("fetch(request)") ?? -1;
  const cache = navigate?.indexOf("caches.match") ?? -1;
  return [
    ["sw.js：install 时 skipWaiting()（新壳不被旧页拖着）", /self\.skipWaiting\(\)/.test(text), ""],
    ["sw.js：activate 时 clients.claim()（不要求用户关掉所有标签页）", /self\.clients\.claim\(\)/.test(text), ""],
    ["sw.js：有 navigate 分支", navigate !== undefined, navigate === undefined ? "找不到 request.mode === \"navigate\"" : ""],
    [
      "sw.js：navigate 先走网络（network-first）",
      network !== -1 && cache !== -1 && network < cache,
      navigate === undefined ? "没有 navigate 分支" : `fetch@${network} caches.match@${cache}`,
    ],
    ["sw.js：navigate 网络失败时回缓存兜底", navigate !== undefined && /catch\(/.test(navigate), ""],
  ];
}

/** 应用侧：不许自动 reload、不许更新提示；SW 的注册只在 main.tsx。 */
export function appChecks(files) {
  const offendersOf = (needle) => files.filter((file) => stripComments(file.text).includes(needle)).map((file) => file.path);
  const controllerChange = offendersOf("controllerchange");
  /*
   * 只有 main.tsx 允许**注册/监听** SW。读 `navigator.serviceWorker.controller` 是合法的
   * （`api/vitals.ts` 用它记 `sw` 字段：这个页面到底是不是被 SW 控制着），它不是更新策略。
   */
  const swFiles = files
    .filter((file) => /navigator\.serviceWorker\.(register|addEventListener)/.test(stripComments(file.text)))
    .map((file) => file.path);
  const main = files.find((file) => file.path === "main.tsx");
  const mainCode = main === undefined ? "" : stripComments(main.text);
  const promptLiterals = [];
  for (const file of files) {
    for (const match of stripComments(file.text).matchAll(/"([^"\n]{1,80})"|'([^'\n]{1,80})'|`([^`\n]{1,80})`/g)) {
      const literal = match[1] ?? match[2] ?? match[3] ?? "";
      if (/新版本|版本更新|更新已就绪|刷新以更新|更新以生效|点击刷新/.test(literal)) promptLiterals.push(`${file.path}: ${literal}`);
    }
  }
  return [
    ["应用侧：没有 controllerchange 监听（不自动 reload）", controllerChange.length === 0, controllerChange.join(", ")],
    ["应用侧：SW 的注册/监听只在 main.tsx", swFiles.length === 1 && swFiles[0] === "main.tsx", swFiles.join(", ")],
    ["main.tsx：仍注册 /sw.js", mainCode.includes('register("/sw.js")'), ""],
    ["main.tsx：注册受 PROD 约束（开发态不被 SW 缓存模块）", /import\.meta\.env\.PROD/.test(mainCode), ""],
    ["应用侧：没有'新版本/刷新更新'的提示文案", promptLiterals.length === 0, promptLiterals.join(" / ")],
  ];
}

function sourceFiles() {
  const out = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path, `${prefix}${entry.name}/`); continue; }
      if (!/\.(ts|tsx)$/.test(entry.name)) continue;
      out.push({ path: `${prefix}${entry.name}`, text: readFileSync(path, "utf8") });
    }
  };
  walk(SRC_DIR, "");
  return out;
}

const runAll = () => {
  for (const [name, ok, detail] of swChecks(readFileSync(SW_PATH, "utf8"))) check(name, ok, detail);
  for (const [name, ok, detail] of appChecks(sourceFiles())) check(name, ok, detail);
};

if (process.argv.includes("--self-test")) {
  /*
   * 活性：三份改坏的源码必须各自报红。这里直接调判据函数（不落盘临时文件），
   * 断的是"判据能不能咬住"，不是"文件路径能不能读"。
   */
  const sw = readFileSync(SW_PATH, "utf8");
  const broken = [
    ["删掉 skipWaiting()", sw.replace("self.skipWaiting();", "")],
    // 把 navigate 分支整段换成 cache-first：先查缓存，网络只作后备
    ["navigate 改成 cache-first", sw.replace(
      /if \(request\.mode === "navigate"\) \{\n[\s\S]*?\n    return;\n  \}/,
      'if (request.mode === "navigate") {\n    event.respondWith(caches.match(url.pathname, { ignoreVary: true }).then((cached) => cached ?? fetch(request)));\n    return;\n  }',
    )],
  ];
  let selfFailures = 0;
  for (const [label, text] of broken) {
    const failed = swChecks(text).filter(([, ok]) => !ok).map(([name]) => name);
    const ok = failed.length > 0;
    console.log(`${ok ? "✔" : "✖"} 活性：${label} → 必须变红`, ok ? `（${failed.length} 项红）` : "");
    if (!ok) selfFailures += 1;
  }
  const files = sourceFiles();
  const injected = [
    ...files,
    { path: "update-toast.ts", text: 'navigator.serviceWorker.addEventListener("controllerchange", () => location.reload());\nconst copy = "有新版本可用，点击刷新以更新";\n' },
  ];
  const appFailed = appChecks(injected).filter(([, ok]) => !ok).map(([name]) => name);
  console.log(`${appFailed.length > 0 ? "✔" : "✖"} 活性：加一个 controllerchange 自动 reload + 提示文案 → 必须变红（${appFailed.length} 项红）`);
  if (appFailed.length === 0) selfFailures += 1;
  if (selfFailures > 0) { console.error(`活性验证失败 ${selfFailures} 项：判据没有咬住`); process.exit(1); }
  console.log("活性验证通过（改坏的三处各自报红）");
  process.exit(0);
}

runAll();
if (failures.length > 0) {
  console.error(`更新策略契约失败 ${failures.length} 项`);
  process.exit(1);
}
console.log("更新策略契约通过（静默 + navigate network-first）");
