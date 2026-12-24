#!/usr/bin/env node
// 身份地基迁移 CLI（Task 0001 · P0-A/C；P1 两段式）。**不碰用户实例**——跑在目标家目录上：
//
//   LIFEOS_HOME=~/.lifeos node scripts/migrate-identity.mjs --scope=files --owner-id=<human 实体 id>
//   LIFEOS_HOME=~/.lifeos node scripts/migrate-identity.mjs --scope=runtime
//   LIFEOS_HOME=~/.lifeos node scripts/migrate-identity.mjs --rollback
//
// 两段式（2026-12-21）：files 只改 git 跟踪的文件（**不读不写 state/、memory/**）；
// runtime 只写运行数据（entity_origin 回填，OR IGNORE 幂等）。核心逻辑在 src/migrations/users-id.ts。
// 输出 JSON（留档用）；退出码：0 成功 / 2 参数或环境错误 / 1 迁移失败。
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const USAGE = `用法：
  pnpm entities:migrate [--dry-run | --apply | --rollback] [--scope=files|runtime|all] [--owner-id=<id>]
  （等价：LIFEOS_HOME=<家目录> node scripts/migrate-identity.mjs …）

  --dry-run         只列清单（不写任何东西）；owner id 取文件侧的 human 实体（不读运行库）。
  --apply           执行（与缺省相同）；重复跑是幂等 no-op。
  --scope=files     只改 git 跟踪的文件：users/ 改名、user.json.id、LEGACY 指针、实体名继承/createdAt 回填。
                    **不读不写 state/、memory/**；owner id 取自 agents/<id>/agent.json（kind:"human"），
                    或用 --owner-id 显式给（仍要过文件侧校验）。
  --scope=runtime   只写运行数据：state/guest.db 的 entity_origin 回填（幂等）。
  --scope=all       两段连续跑（缺省；仅主区、停服后使用）。
  --rollback        只回滚 files 段（目录改名）；与 --scope=runtime 不兼容。
  --help            打印本用法。

不自动创建 owner：缺 --owner-id 又读不到唯一 owner 时直接失败（防止在空 state/ 里捏造新 uuid）。
`;

const SCOPES = ["files", "runtime", "all"];

class UsageError extends Error {}

const fail = (message) => { throw new UsageError(message); };

/** 读 users/ 下的目录名（只读；不存在返回空）。 */
const listUserDirs = (home) => {
  try {
    return readdirSync(join(home, "users"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
};

function parseArgs(argv) {
  let scope = "all";
  let ownerId;
  let rollback = false;
  let dryRun = false;
  let apply = false;
  for (const arg of argv) {
    if (arg === "--rollback") { rollback = true; continue; }
    if (arg === "--dry-run") { dryRun = true; continue; }
    if (arg === "--apply") { apply = true; continue; }
    if (arg.startsWith("--scope=")) { scope = arg.slice("--scope=".length); continue; }
    if (arg.startsWith("--owner-id=")) { ownerId = arg.slice("--owner-id=".length).trim(); continue; }
    fail(`未知参数：${arg}`);
  }
  if (!SCOPES.includes(scope)) fail(`--scope 只能是 files|runtime|all，收到：${scope === "" ? "（空）" : scope}`);
  if (ownerId === "") fail("--owner-id 不能为空");
  if (dryRun && apply) fail("--dry-run 与 --apply 只能给一个");
  if (dryRun && rollback) fail("--dry-run 只列迁移清单，不能与 --rollback 同时用");
  if (rollback && scope === "runtime") fail("--rollback 只回滚 files 段（目录改名），与 --scope=runtime 不兼容");
  return { scope, ownerId, rollback, dryRun };
}

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const { scope, ownerId, rollback, dryRun } = parseArgs(argv);

  const home = process.env.LIFEOS_HOME?.trim();
  if (home === undefined || home === "") fail("需要 LIFEOS_HOME 指向目标家目录");

  const { runIdentityMigration, rollbackIdentityMigration, findHumanOwnerIds, previewIdentityMigration } =
    await import("../src/migrations/users-id.ts");

  if (rollback) {
    const { reverted } = await rollbackIdentityMigration(home);
    console.log(JSON.stringify({ rollback: true, reverted: reverted ?? null }));
    return 0;
  }

  // ── owner id：files 段只信文件侧的 human 实体；runtime/all 才看运行库（且不许新建） ──
  const ownerIdFromFiles = async () => {
    const ids = await findHumanOwnerIds(home);
    if (ids.length === 1) return ids[0];
    if (ids.length === 0) {
      fail('agents/*/agent.json 里找不到 kind:"human" 的实体：files 段不查运行库，请显式给 --owner-id');
    }
    fail(`agents/ 里有多个 human 实体（${ids.join(", ")}）：不猜，请显式给 --owner-id`);
  };
  const ownerIdFromRuntime = async () => {
    const dbPath = join(home, "state", "guest.db");
    if (!existsSync(dbPath)) {
      fail(`找不到 ${dbPath}：不给 --owner-id 时不新建 owner（请确认 LIFEOS_HOME，或显式传 --owner-id）`);
    }
    const { listIdentityUsers } = await import("../src/identity.ts");
    const owners = listIdentityUsers("owner");
    if (owners.length === 0) fail("state/guest.db 里没有 owner：不给 --owner-id 时不自动创建（请显式传）");
    if (owners.length > 1) fail(`state/guest.db 里有多个 owner（${owners.map((u) => u.id).join(", ")}）：不猜，请显式传 --owner-id`);
    return owners[0].id;
  };
  const resolvedOwnerId = ownerId ?? (scope === "files" || dryRun ? await ownerIdFromFiles() : await ownerIdFromRuntime());

  if (dryRun) {
    // T2b（A2）：--dry-run 只列清单、不写任何东西（与 --apply 同一份判定口径）。
    const preview = await previewIdentityMigration(home, { ownerId: resolvedOwnerId, scope });
    console.log(JSON.stringify(preview, null, 2));
    return 0;
  }

  const stateBefore = existsSync(join(home, "state"));
  const usersBefore = listUserDirs(home);
  let result;
  try {
    result = await runIdentityMigration(home, { ownerId: resolvedOwnerId, scope });
  } catch (error) {
    console.error(`migrate-identity: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const stateAfter = existsSync(join(home, "state"));
  if (scope === "files" && stateAfter !== stateBefore) {
    console.error(`migrate-identity: files 段动到了 state/（before=${stateBefore} after=${stateAfter}）——护栏失效`);
    return 1;
  }
  if (result.leftover.length > 0) {
    console.error(`migrate-identity: 警告：users/ 里还有未迁移目录 ${result.leftover.join(", ")}（原因见 skipped）`);
  }
  console.log(JSON.stringify({
    scope,
    ownerId: resolvedOwnerId,
    users: result.status,
    from: result.from ?? null,
    to: result.to ?? null,
    entityNameInherited: result.entityNameInherited ?? false,
    createdAtBackfilled: result.createdAtBackfilled ?? false,
    e1Backfilled: result.e1Backfilled,
    adoptedFrom: result.adoptedFrom ?? null,
    skipped: result.skipped ?? [],
    leftover: result.leftover,
    usersBefore,
    usersAfter: listUserDirs(home),
    runtime: { stateBefore, stateAfter },
  }, null, 2));
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`migrate-identity: ${error.message}`);
    console.error(USAGE);
    process.exitCode = 2;
  } else {
    console.error(`migrate-identity: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
