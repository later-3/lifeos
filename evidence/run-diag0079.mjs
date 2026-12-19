import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";

// 0079 P4 · diag 副本生成器：oracle 本体一字不动（任务约束）。
// 唯一差异 = A3 段包 try/catch（断言保留、失败如实标红并注明「等 0080」），
// 目的：oracle 原版在 A3 的 TimeoutError 是 **未捕获异常**（进程 crash），
// A4 永远跑不到；要让 A4 被评估，只能让 A3 的失败变成「优雅红」。这不是删断言。
const repo = process.cwd();
const oracle = "/Users/xulater/.lifeos/agents/e2e-tester/projects/lifeos/features/f-bhbk56tf7gmx/tasks/0015-补测：0074-分享我自己-的访客侧可见性（复盘发现缺口）/repo/frontend/test/guest-human-visibility.mjs";
const out = join(repo, "frontend", "test", "guest-human-visibility-diag0079.mjs");

let source = await readFile(oracle, "utf8");

const anchor = `  // 访客重载(重走真投影真渲染),人的消息在 assistant 侧、且不是访客自己那条。
  await pageA.reload({ waitUntil: "domcontentloaded" });
  await pageA.waitForSelector('[data-testid="guest-conversation"]', { timeout: 15000 });
  const assistantRows = await pageA.locator('[data-testid="guest-message"][data-role="assistant"]').allInnerTexts();
  const userRowsAfter = await pageA.locator('[data-testid="guest-message"][data-role="user"]').allInnerTexts();
  const a3 = assistantRows.some((text) => text.includes(replyText))
    && !userRowsAfter.some((text) => text.includes(replyText))
    && userRowsAfter.some((text) => text.includes(sentText));
  check("A3 人的回复访客可见,且在 assistant 侧(人的话 ≠ 访客的话)", a3,
    \`assistant=\${JSON.stringify(assistantRows.slice(0, 3))} user=\${JSON.stringify(userRowsAfter.slice(0, 3))}\`);`;

if (!source.includes(anchor)) {
  console.error("anchor not found — oracle 形状变了，停止生成副本");
  process.exit(2);
}

const wrapped = `  // 访客重载(重走真投影真渲染),人的消息在 assistant 侧、且不是访客自己那条。
  // 0079 diag：A3 依赖访客会话恢复语义（0080 立单），reload 后 sessionId 丢失 → guest-conversation 不渲染。
  // oracle 原版这里 TimeoutError 未捕获 → 进程 crash → A4 跑不到。包 try/catch 让 A3 如实标红（断言未删）。
  try {
  await pageA.reload({ waitUntil: "domcontentloaded" });
  await pageA.waitForSelector('[data-testid="guest-conversation"]', { timeout: 15000 });
  const assistantRows = await pageA.locator('[data-testid="guest-message"][data-role="assistant"]').allInnerTexts();
  const userRowsAfter = await pageA.locator('[data-testid="guest-message"][data-role="user"]').allInnerTexts();
  const a3 = assistantRows.some((text) => text.includes(replyText))
    && !userRowsAfter.some((text) => text.includes(replyText))
    && userRowsAfter.some((text) => text.includes(sentText));
  check("A3 人的回复访客可见,且在 assistant 侧(人的话 ≠ 访客的话)", a3,
    \`assistant=\${JSON.stringify(assistantRows.slice(0, 3))} user=\${JSON.stringify(userRowsAfter.slice(0, 3))}\`);
  } catch (a3Error) {
    check("A3 人的回复访客可见,且在 assistant 侧(人的话 ≠ 访客的话)", false,
      \`等 0080（访客会话恢复语义）：reload 后 guest-conversation 不渲染 → \${String(a3Error).slice(0, 120)}\`);
  }`;

source = source.replace(anchor, wrapped);
await writeFile(out, source);
console.log("diag copy written:", out);

const child = spawn(process.execPath, ["frontend/test/run-isolated.mjs", "--seed", out], { cwd: repo, stdio: "inherit" });
child.on("exit", (code) => { console.log("run-isolated exit:", code); process.exit(code ?? 0); });
