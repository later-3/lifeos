// 0080 约束③ 验收句的落地证据：oracle 原版复制为 diag 副本（本体不动），
// 注入 /api/guest/sessions 响应计数。计法：reload 后固定沉降 1.5s 必报数——
// 恢复失败（基线模式）也要报数，与启用版做增量对照（恢复新增的请求数 = 启用 − 基线）。
import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";

const repo = process.cwd();
const oracle = "/Users/xulater/.lifeos/agents/e2e-tester/projects/lifeos/features/f-bhbk56tf7gmx/tasks/0015-补测：0074-分享我自己-的访客侧可见性（复盘发现缺口）/repo/frontend/test/guest-human-visibility.mjs";
const out = join(repo, "frontend", "test", "guest-human-visibility-diag0080.mjs");

let source = await readFile(oracle, "utf8");

const anchor = `  await pageA.reload({ waitUntil: "domcontentloaded" });
  await pageA.waitForSelector('[data-testid="guest-conversation"]', { timeout: 15000 });`;

if (!source.includes(anchor)) {
  console.error("anchor not found — oracle 形状变了，停止生成副本");
  process.exit(2);
}

const injected = [
  '  // 0080 约束③：恢复零新增请求——数 /sessions 列表响应（精确结尾匹配，不把 /messages 数进去）',
  '  let sessionsListResponses = 0;',
  '  pageA.on("response", (r) => { try { if (new URL(r.url()).pathname.endsWith("/api/guest/sessions")) sessionsListResponses += 1; } catch { /* 忽略非法 URL */ } });',
  '  await pageA.reload({ waitUntil: "domcontentloaded" });',
  '  try {',
  '    await pageA.waitForSelector(\'[data-testid="guest-conversation"]\', { timeout: 15000 });',
  '  } catch { /* 基线模式（恢复禁用）会超时：照样报数 */ }',
  '  await pageA.waitForTimeout(1500);',
  '  console.log("[0080约束③] /sessions 列表请求数（reload 后 1.5s 窗口）:", sessionsListResponses);',
].join("\n");

source = source.replace(anchor, injected);
await writeFile(out, source);
console.log("diag0080 copy written:", out);

const child = spawn(process.execPath, ["frontend/test/run-isolated.mjs", "--seed", out], { cwd: repo, stdio: "inherit" });
child.on("exit", (code) => { console.log("run-isolated exit:", code); process.exit(code ?? 0); });
