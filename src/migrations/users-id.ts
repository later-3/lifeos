// 身份地基迁移（Task 0001 · P0-A/C）：账号 id 统一 + E1 回填。**可重入、可回滚**。
//
// 两阶段（03-设计修订 §7 实施顺序 1→2）：
//  1. users/<legacy>/ → users/<ownerId>/：目录 rename + user.json 的 id 改写 + LEGACY 指针一版
//     （回滚 = 按指针反向 rename + 删指针，`--rollback`）；
//  2. E1 回填：现有 **ai** 实体（**含归档**——归档不删 E1，迁移口径一致）全部 insert
//     `(local, <id>, ownerId)`，幂等（OR IGNORE）；**human 不打**（"我是谁"由账号 id 决定）。
//
// 安全边界：**只操作 `users/` 与 `agents/` 的目录与文件**，不碰用户实例的其它任何东西；
// 幂等靠三道闸：目标目录已存在 → 跳过；LEGACY 指针已存在 → 跳过；E1 用 OR IGNORE。
import { readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureOwnerUser } from "../identity.ts";
import { agentKindOf } from "../agents.ts";
import { countByEntity, insertEntityOrigin } from "../entity-origin.ts";

const USERS_DIR = "users";
const LEGACY_PREFIX = "LEGACY-";

export type MigrationResult = {
  status: "migrated" | "skipped" | "nothing";
  from?: string;
  to?: string;
  /** E1 回填的**新插入**行数（OR IGNORE 跳过的不计） */
  e1Backfilled: number;
};

const userJsonPath = (home: string, id: string) => join(home, USERS_DIR, id, "user.json");

/** 阶段 1：账号 id 统一（users/<legacy>/ → users/<ownerId>/）。可重入。 */
async function migrateUsersDir(home: string): Promise<Omit<MigrationResult, "e1Backfilled">> {
  const owner = ensureOwnerUser();
  const usersRoot = join(home, USERS_DIR);
  const entries = await readdir(usersRoot, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);

  // 目标已存在（重入）：确保 LEGACY 指针内容正确，其余不动
  if (dirs.includes(owner.id)) {
    for (const pointer of dirs.filter((d) => d.startsWith(LEGACY_PREFIX))) {
      const marker = join(usersRoot, pointer);
      const text = await readFile(marker, "utf8").catch(() => "");
      if (text.trim() !== owner.id) await writeFile(marker, owner.id, "utf8");
    }
    return { status: "skipped", to: owner.id };
  }

  // 旧目录：有 user.json 的非 owner、非指针目录（单用户现状至多一个）
  const legacy = dirs.find((d) => !d.startsWith(LEGACY_PREFIX) && d !== owner.id);
  if (legacy === undefined) return { status: "nothing" };

  await rename(join(usersRoot, legacy), join(usersRoot, owner.id));
  // user.json 的 id 改写为 identity id（四套 id 的一套就地消灭）
  const jsonPath = userJsonPath(home, owner.id);
  const raw = JSON.parse(await readFile(jsonPath, "utf8")) as Record<string, unknown>;
  raw.id = owner.id;
  await writeFile(jsonPath, JSON.stringify(raw, null, 2) + "\n", "utf8");
  // LEGACY 指针一版（回滚依据；下一版清删）
  await writeFile(join(usersRoot, `${LEGACY_PREFIX}${legacy}`), owner.id, "utf8");
  return { status: "migrated", from: legacy, to: owner.id };
}

/** 阶段 2：E1 回填——扫描 agents/ 下**全部**实体目录（含归档），仅 ai 打行。幂等（OR IGNORE）。 */
async function backfillEntityOrigin(home: string): Promise<number> {
  const owner = ensureOwnerUser();
  const agentsRoot = join(home, "agents");
  const entries = await readdir(agentsRoot, { withFileTypes: true }).catch(() => []);
  let inserted = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const text = await readFile(join(agentsRoot, entry.name, "agent.json"), "utf8").catch(() => undefined);
    if (text === undefined) continue;
    try {
      const record = JSON.parse(text) as Record<string, unknown>;
      if (agentKindOf(record as never) !== "ai") continue; // human 不打（评审关门决策）
      const before = countByEntity(entry.name);
      insertEntityOrigin(entry.name, owner.id);
      if (countByEntity(entry.name) > before) inserted += 1;
    } catch { /* 坏 agent.json：跳过（迁移不因单个坏实体失败） */ }
  }
  return inserted;
}

/** 迁移入口（两阶段顺序执行；幂等——重复跑是 no-op）。 */
export async function runIdentityMigration(home: string): Promise<MigrationResult> {
  const usersResult = await migrateUsersDir(home);
  const e1Backfilled = await backfillEntityOrigin(home);
  return { ...usersResult, e1Backfilled };
}

/** 回滚入口（只回滚阶段 1 的目录改名；E1 行不动——回填是"补事实"，幂等无害）。 */
export async function rollbackIdentityMigration(home: string): Promise<{ reverted: string | undefined }> {
  const usersRoot = join(home, USERS_DIR);
  const entries = await readdir(usersRoot, { withFileTypes: true }).catch(() => []);
  const pointer = entries.find((e) => e.isFile() && e.name.startsWith(LEGACY_PREFIX));
  if (pointer === undefined) return { reverted: undefined };
  const ownerId = (await readFile(join(usersRoot, pointer.name), "utf8")).trim();
  const legacyId = pointer.name.slice(LEGACY_PREFIX.length);
  await rename(join(usersRoot, ownerId), join(usersRoot, legacyId));
  // 数据保全：迁移改写过 user.json 的 id——回滚要**完整**还原（目录名 + 内部 id）
  const jsonPath = join(usersRoot, legacyId, "user.json");
  const raw = JSON.parse(await readFile(jsonPath, "utf8").catch(() => "{}")) as Record<string, unknown>;
  if (raw.id === ownerId) {
    raw.id = legacyId;
    await writeFile(jsonPath, JSON.stringify(raw, null, 2) + "\n", "utf8");
  }
  await unlink(join(usersRoot, pointer.name));
  return { reverted: legacyId };
}
