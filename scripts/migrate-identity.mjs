#!/usr/bin/env node
// 身份地基迁移 CLI（Task 0001 · P0-A/C）。**不碰用户实例**——跑在目标家目录上：
//
//   LIFEOS_HOME=~/.lifeos node scripts/migrate-identity.mjs            # 迁移（两阶段，幂等）
//   LIFEOS_HOME=~/.lifeos node scripts/migrate-identity.mjs --rollback # 回滚阶段 1 的目录改名
//
// 输出前后计数（留档用）。核心逻辑在 src/migrations/users-id.ts（测试直接 import）。
import { process } from "node:process";

const home = process.env.LIFEOS_HOME;
if (home === undefined || home === "") {
  console.error("需要 LIFEOS_HOME 指向目标家目录");
  process.exit(2);
}

const { runIdentityMigration, rollbackIdentityMigration } = await import("../src/migrations/users-id.ts");
const { ensureOwnerUser } = await import("../src/identity.ts");
const { readdir } = await import("node:fs/promises");
const { join } = await import("node:path");

const rollback = process.argv.includes("--rollback");

if (rollback) {
  const { reverted } = await rollbackIdentityMigration(home);
  console.log(JSON.stringify({ rollback: true, reverted: reverted ?? null }));
  process.exit(0);
}

const owner = ensureOwnerUser();
const usersBefore = (await readdir(join(home, "users"), { withFileTypes: true }).catch(() => [])).map((e) => e.name);
const result = await runIdentityMigration(home);
const usersAfter = (await readdir(join(home, "users"), { withFileTypes: true }).catch(() => [])).map((e) => e.name);

console.log(JSON.stringify({
  ownerId: owner.id,
  users: result.status,
  from: result.from ?? null,
  to: result.to ?? null,
  e1Backfilled: result.e1Backfilled,
  usersBefore,
  usersAfter,
}, null, 2));
