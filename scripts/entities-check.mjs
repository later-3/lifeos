#!/usr/bin/env node
// T7 防再犯门禁（A8 · f-ofskfnc9g73a）：`pnpm entities:check`
//
// 断言「同一个实体只有一套载体」的九条判据（E1–E9），与 test/entity-carriers.test.mjs
// 共用同一实现（src/entity-carriers.ts）——门禁跑的是"此刻的真仓 + 真 home"，测试跑的是
// 活性（放违规样本必红）。任何一条不满足 → 退出码 1（CI / 合并前可挂）。
//
// 用法：node scripts/entities-check.mjs（无参数；srcRoot = 本仓 src/，home = resolveHome()）
// 真家目录读不进（EPERM）会打进 skipped——不是问题，但会注明，不假绿。
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { entityCarrierReport } from "../src/entity-carriers.ts";
import { resolveHome } from "../src/home.ts";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const report = await entityCarrierReport({ srcRoot: join(repoRoot, "src"), home: resolveHome() });

if (report.skipped.length > 0) {
  console.log(`skipped（已注明原因，不假绿）：`);
  for (const entry of report.skipped) console.log(`  - ${entry}`);
}
if (report.issues.length === 0) {
  console.log("entity-carriers：0 问题（E1–E9 全部满足：实体只此一套载体）");
  process.exit(0);
}
console.error(`entity-carriers：${report.issues.length} 个问题：`);
for (const issue of report.issues) console.error(`  [${issue.id}] ${issue.detail}`);
process.exit(1);
