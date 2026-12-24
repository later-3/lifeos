/**
 * 系统 `/tmp` 真写收口守卫（一切归家 C2c · feat f-qaw5zxw33ft5 · 来源 C2b 收尾 §3 #2–#12）。
 *
 * C2b 查出 11 个文件把临时产物真写到系统 `/tmp`；C2c 全部收口到家内 tmp
 * （`<LIFEOS_HOME>/tmp/<purpose>/<YYYYMMDD>`，唯一实现 scripts/home-tmp-core.mjs）
 * 或 `tmpdir()` 下的 mkdtemp + 清理。这份守卫防回归：**代码里不允许再出现系统 `/tmp` 路径字面量**。
 *
 * 判据：
 * - 去掉注释（保留行号）后，找「以 `/tmp` 开头的路径 token」——`(?<![\w.-])\/tmp(?=$|[/\s"'\`])`；
 *   `.lifeos/tmp/...` 这类家内 tmp 是 `/tmp` 前面紧贴 `s`，**不算**；
 * - 唯一白名单：`scripts/resolve-jit-symbols.mjs` 的只读 V8 perf map 目录（`PERF_DIR = "/tmp"` 与其错误文案）——
 *   V8 固定写 `/tmp/perf-*.map`，它只读不写（C2b #2 明确不改）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** C2b §3 #2–#12 的 11 个文件（真写系统 /tmp 的清单）。 */
const FILES = [
  "scripts/resolve-jit-symbols.mjs",
  "scripts/verify-freeze-during-record.mjs",
  "scripts/host-sync.mjs",
  "scripts/host-switch.mjs",
  "scripts/readme-shots.mjs",
  "scripts/readme-studio/run.mjs",
  "frontend/test/turn-heads.mjs",
  "frontend/test/response-bar.mjs",
  "frontend/test/snap-composer.mjs",
  "evidence/chromium-in-profile.mjs",
  "evidence/chromium-compare.mjs",
];

/**
 * 白名单（只留 C2b 判定的「非真写」）：
 * - resolve-jit-symbols：只读 V8 perf map 目录（V8 固定写 /tmp，本脚本只读，C2b #2 明确不改）与其错误文案；
 * - response-bar：SSE 事件夹具里的 tool_call/tool_start 入参 `path: "/tmp/x|y"`（只作数据显示，不碰 fs，C2b 判 C 类）。
 */
const ALLOWED = new Map([
  ["scripts/resolve-jit-symbols.mjs", [
    /const PERF_DIR = "\/tmp";/,
    /找不到 \/tmp\/perf-\*\.map/,
  ]],
  ["frontend/test/response-bar.mjs", [
    /arguments: \{ path: "\/tmp\/[xy]" \}/,
  ]],
]);

/**
 * 去掉 `//` 与 `/* *\/` 注释，注释字符换成空格、保留换行（行号不变）。
 * - 字符串（' "）与模板字面量（`…`）内的 `//` 不当注释；
 * - 模板字面量的 `${…}` 嵌套（含嵌套反引号模板，如 `shq` 的 `'${String(t).replace(/'/g, `'\\''`)}'`）
 *   用状态栈处理：`${` 压一层 code（记花括号深度），对应 `}` 弹回 template；
 * - 正则字面量（如 `/'/g`、`/^perf-\d+\.map$/`）按前一个有效字符判开始（`( , = : [ ! & | ? { } ;` 等之后），
 *   内部不把 `'` / `"` / `` ` `` 当字符串（否则 `/'/g` 会把后面的反引号模板吞掉）；
 * - 结束时状态栈必须回到单层 code，否则抛错（防静默失步——失步会让注释里的 `/tmp` 假阳性）。
 */
function stripComments(source) {
  let out = "";
  const stack = [{ kind: "code", braces: 0, templateExpr: false }];
  const top = () => stack[stack.length - 1];
  const REGEX_AFTER = "(,=:[!&|?{};+-*%^~<>";
  const REGEX_KEYWORDS = new Set(["return", "typeof", "case", "in", "of", "new", "delete", "void", "throw", "else", "do", "yield", "await"]);
  const regexAllowedAfter = () => {
    const tail = out.slice(-32).replace(/\s+$/, "");
    if (tail === "") return true;
    if (REGEX_AFTER.includes(tail[tail.length - 1])) return true;
    const word = /([A-Za-z_$][\w$]*)$/.exec(tail)?.[1];
    return word !== undefined && REGEX_KEYWORDS.has(word);
  };
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    const state = top();
    if (state.kind === "line") {
      if (ch === "\n") { stack.pop(); out += "\n"; } else out += " ";
      continue;
    }
    if (state.kind === "block") {
      if (ch === "*" && next === "/") { stack.pop(); out += "  "; i += 1; continue; }
      out += ch === "\n" ? "\n" : " ";
      continue;
    }
    if (state.kind === "string") {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i += 1; continue; }
      if (ch === state.quote) stack.pop();
      continue;
    }
    if (state.kind === "regex") {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i += 1; continue; }
      if (ch === "[") { state.inClass = true; continue; }
      if (ch === "]") { state.inClass = false; continue; }
      if (ch === "/" && !state.inClass) { stack.pop(); continue; }
      if (ch === "\n") stack.pop(); // 正则不跨行：安全退回 code
      continue;
    }
    if (state.kind === "template") {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i += 1; continue; }
      if (ch === "`") { stack.pop(); continue; }
      if (ch === "$" && next === "{") { out += "{"; i += 1; stack.push({ kind: "code", braces: 0, templateExpr: true }); continue; }
      continue;
    }
    // code
    if (ch === "/" && next === "/") { stack.push({ kind: "line" }); out += "  "; i += 1; continue; }
    if (ch === "/" && next === "*") { stack.push({ kind: "block" }); out += "  "; i += 1; continue; }
    if (ch === "/" && regexAllowedAfter()) { stack.push({ kind: "regex", inClass: false }); out += ch; continue; }
    if (ch === "'" || ch === '"') { stack.push({ kind: "string", quote: ch }); out += ch; continue; }
    if (ch === "`") { stack.push({ kind: "template" }); out += ch; continue; }
    if (ch === "{") { state.braces += 1; out += ch; continue; }
    if (ch === "}") {
      if (state.braces === 0 && state.templateExpr) { stack.pop(); out += ch; continue; }
      state.braces = Math.max(0, state.braces - 1);
      out += ch;
      continue;
    }
    out += ch;
  }
  if (stack.length !== 1 || stack[0].kind !== "code") {
    throw new Error(`stripComments 状态失步：结束时栈=${JSON.stringify(stack.map((s) => s.kind))}`);
  }
  return out;
}

/** 代码（去注释后）里以 `/tmp` 开头的路径 token：`{ line, text }`。 */
function systemTmpRefs(code) {
  const refs = [];
  const lines = code.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    // 前一个字符不能是路径字（`.lifeos/tmp` 的 `s`）或 `-`（`host-sync-tmp` 之类）：那不是系统 /tmp
    for (const match of line.matchAll(/(?<![\w.-])\/tmp(?=$|[/\s"'`+])/g)) {
      refs.push({ line: index + 1, text: line.trim() });
    }
  }
  return refs;
}

test("T-C2c-1 去注释器保留行号、不把字符串里的 // 当注释", () => {
  const sample = [
    'const url = "http://x//y"; // /tmp/a',
    "/* /tmp/b */",
    "const p = '/tmp/c';",
  ].join("\n");
  const stripped = stripComments(sample);
  assert.equal(stripped.split("\n").length, 3);
  assert.ok(stripped.includes('"http://x//y"'), "字符串内的 // 不能被当注释");
  assert.ok(!stripped.includes("/tmp/a") && !stripped.includes("/tmp/b"), "注释里的 /tmp 必须被去掉");
  assert.ok(stripped.includes("'/tmp/c'"), "代码里的 /tmp 必须保留（守卫才能抓到）");
});

test("T-C2c-1b 嵌套模板（${…} 里的反引号模板，如 shq）之后的状态不失步", () => {
  const sample = [
    "const shq = (text) => `'${String(text).replace(/'/g, `'\\\\''`)}'`; // /tmp/comment-after-nested",
    'const p = "/tmp/code-after";',
    "const q = `a ${`b ${x}`} c`; // /tmp/comment-after-double-nested",
    'const r = "/tmp/code-after2";',
  ].join("\n");
  const stripped = stripComments(sample);
  assert.equal(stripped.split("\n").length, 4);
  assert.ok(!stripped.includes("/tmp/comment-after-nested"), "嵌套模板后的行注释必须被剥离");
  assert.ok(!stripped.includes("/tmp/comment-after-double-nested"), "双层嵌套模板后的行注释必须被剥离");
  assert.ok(stripped.includes('"/tmp/code-after"') && stripped.includes('"/tmp/code-after2"'), "代码里的 /tmp 必须保留");
});

test("T-C2c-1c 11 个被检文件去注释后状态栈都回到 code（含 shq 嵌套模板的 host-sync / host-switch）", () => {
  for (const rel of FILES) {
    const code = stripComments(readFileSync(join(ROOT, rel), "utf8"));
    assert.ok(typeof code === "string" && code.length > 0, `${rel} 去注释结果为空`);
  }
  // 失步时 shq 之后的注释不会被剥离——用两处已知注释作活证
  const syncCode = stripComments(readFileSync(join(ROOT, "scripts/host-sync.mjs"), "utf8"));
  assert.ok(!syncCode.includes("keepalive"), "host-sync 的 shq 之后注释未被剥离（状态失步）");
  const switchCode = stripComments(readFileSync(join(ROOT, "scripts/host-switch.mjs"), "utf8"));
  assert.ok(!switchCode.includes("候选配置先校验"), "host-switch 的 shq 之后注释未被剥离（状态失步）");
  assert.ok(!switchCode.includes("一端的运行态"), "host-switch 的 shq 之后注释未被剥离（状态失步）");
});

test("T-C2c-2 11 个文件代码里无系统 /tmp 路径字面量（只读 perf map 白名单除外）", () => {
  const offenders = [];
  for (const rel of FILES) {
    const code = stripComments(readFileSync(join(ROOT, rel), "utf8"));
    const allowed = ALLOWED.get(rel) ?? [];
    for (const ref of systemTmpRefs(code)) {
      if (allowed.some((pattern) => pattern.test(ref.text))) continue;
      offenders.push(`${rel}:${ref.line}  ${ref.text}`);
    }
  }
  assert.deepEqual(offenders, [], `这些位置还在写系统 /tmp：\n${offenders.join("\n")}`);
});

test("T-C2c-3 家内 tmp 路径（.lifeos/tmp/…）不算系统 /tmp（判据不误伤）", () => {
  const refs = systemTmpRefs('const p = join(home, ".lifeos", "tmp", "turn-heads");\nconst q = "$HOME/.lifeos/tmp/host-sync-1";');
  assert.deepEqual(refs, [], "家内 tmp 路径不能被当成系统 /tmp");
});
