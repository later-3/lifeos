// `pnpm home:sync` 的命令行入口（Task 0065）。
//
// 与 `install.ts` 同一个理由独立成文件：`home-sync.ts` 若被服务端代码引用，
// CLI 逻辑会跟着打进 `dist/server.mjs`，守卫就失效了。这里只做 CLI。
//
// 用法：
//   pnpm home:sync            # dry-run：只打印计划
//   pnpm home:sync --apply    # 真正写入
import { planHomeSync, applyHomeSync, formatSyncPlan } from "./home-sync.ts";
import { resolveHome } from "./home.ts";
import { join } from "node:path";

const templateRoot = join(process.cwd(), ".lifeos");
const home = resolveHome();
const apply = process.argv.includes("--apply");

const plan = await planHomeSync(templateRoot, home);
if (apply) await applyHomeSync(templateRoot, home, plan);
console.log(formatSyncPlan(plan, templateRoot, home, apply));

const pending = plan.entries.filter((entry) => entry.action !== "same").length;
if (!apply && pending > 0) process.exitCode = 0;   // dry-run 有差异不是失败
