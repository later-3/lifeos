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
import { writeTextAtomic } from "../atomic-file.ts";

const USERS_DIR = "users";
const LEGACY_PREFIX = "LEGACY-";

export type MigrationResult = {
  status: "migrated" | "skipped" | "repaired" | "nothing";
  from?: string;
  to?: string;
  /** M3-1：被跳过的目录与原因（不校验不迁移） */
  skipped?: Array<{ dir: string; reason: string }>;
  /** M2：是否把 user.json.name 继承进了 human 实体 */
  entityNameInherited?: boolean;
  /** E1 回填的**新插入**行数（OR IGNORE 跳过的不计） */
  e1Backfilled: number;
};

const userJsonPath = (home: string, id: string) => join(home, USERS_DIR, id, "user.json");

/** user.json 原子写（Task 0003 · M3-3）：**复用 writeTextAtomic**（随机 tmp 后缀，并发安全——
 * reviewer 0005 · P7-a：固定 .tmp 两路并发互相踩，8 路并发抛 7 个 ENOENT）。
 * 不要在此自写 tmp+rename。 */
async function writeUserJsonAtomic(home: string, id: string, raw: Record<string, unknown>): Promise<void> {
  await writeTextAtomic(userJsonPath(home, id), JSON.stringify(raw, null, 2) + "\n");
}

/**
 * 阶段 1（Task 0003 · M3 重写）：账号 id 统一。
 *
 * - **选源必须校验**：目录里有 user.json、且其 `id` 与目录名一致——否则跳过并记入 `skipped`
 *   （实测：无 user.json 的假目录 `users/aaa-fake` 被 rename 成 owner 目录后 ENOENT，真目录没迁）；
 * - **目标存在不许 skip**：核对/修正目标的 `user.json.id` → ownerId（原子写），保证 id 真的被修；
 * - LEGACY 指针一版（回滚依据）。
 */
async function migrateUsersDir(home: string): Promise<Omit<MigrationResult, "e1Backfilled">> {
  const owner = ensureOwnerUser();
  const usersRoot = join(home, USERS_DIR);
  const entries = await readdir(usersRoot, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  const skipped: Array<{ dir: string; reason: string }> = [];

  // ── 目标已存在：不 skip——核对/修正 user.json.id → ownerId（M3-2），保证 id 真的被修 ──
  if (dirs.includes(owner.id)) {
    // 目标存在：不 skip（M3-2）——核对/修正 user.json.id → ownerId；真修了才叫 repaired
    const jsonPath = userJsonPath(home, owner.id);
    let raw: Record<string, unknown> | undefined;
    try {
      raw = JSON.parse(await readFile(jsonPath, "utf8")) as Record<string, unknown>;
    } catch { raw = undefined; }
    let repaired = false;
    if (raw === undefined) {
      // 目标目录在但 user.json 缺失/坏：造最小实体档案（id 正确），其余字段由实体/继承链补
      await writeUserJsonAtomic(home, owner.id, { id: owner.id, name: owner.username, createdAt: new Date().toISOString() });
      repaired = true;
    } else if (raw.id !== owner.id) {
      raw.id = owner.id;
      await writeUserJsonAtomic(home, owner.id, raw);
      repaired = true;
    }
    for (const pointer of dirs.filter((d) => d.startsWith(LEGACY_PREFIX))) {
      const marker = join(usersRoot, pointer);
      if ((await readFile(marker, "utf8").catch(() => "")).trim() !== owner.id) {
        await writeFile(marker, owner.id, "utf8");
        repaired = true;
      }
    }
    return { status: repaired ? "repaired" : "skipped", to: owner.id, skipped };
  }

  // ── 选源：目录里有 user.json 且其 id 与目录名一致（M3-1），否则跳过并记录 ──
  let source: { dir: string; raw: Record<string, unknown> } | undefined;
  for (const d of dirs.filter((x) => !x.startsWith(LEGACY_PREFIX))) {
    const text = await readFile(userJsonPath(home, d), "utf8").catch(() => undefined);
    if (text === undefined) {
      skipped.push({ dir: d, reason: "缺 user.json（不是有效用户实体目录）" });
      continue;
    }
    try {
      const raw = JSON.parse(text) as Record<string, unknown>;
      const id = typeof raw.id === "string" ? raw.id : "";
      if (id === "") {
        skipped.push({ dir: d, reason: "user.json 缺 id" });
        continue;
      }
      if (id !== d) {
        skipped.push({ dir: d, reason: `user.json.id(${id}) 与目录名不一致` });
        continue;
      }
      source = { dir: d, raw };
      break;
    } catch {
      skipped.push({ dir: d, reason: "user.json 坏 JSON" });
    }
  }
  if (source === undefined) return { status: "nothing", skipped };

  // ── 迁移：rename → 原子改写 user.json.id → LEGACY 指针 ──
  await rename(join(usersRoot, source.dir), join(usersRoot, owner.id));
  const migrated = { ...source.raw, id: owner.id };
  await writeUserJsonAtomic(home, owner.id, migrated);
  await writeFile(join(usersRoot, `${LEGACY_PREFIX}${source.dir}`), owner.id, "utf8");
  return { status: "migrated", from: source.dir, to: owner.id, skipped };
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

/** M2（Task 0003）：把 user.json.name 写进**已存在的 human 实体**（一次性继承）。
 *
 * 真机场景：实体在 0001 之前就已创建，name 是旧硬编码 "owner"——迁移把目录 id 修对了、
 * 实体仍叫 owner。幂等口径：**实体 name 已等于 user.json.name（或已非默认名）→ 跳过**——
 * 重复跑不覆盖用户后来的改名（PUT /api/profile 的产物）。
 */
async function inheritEntityName(home: string): Promise<{ changed: boolean }> {
  const owner = ensureOwnerUser();
  const entityPath = join(home, "agents", owner.id, "agent.json");
  let entity: Record<string, unknown> | undefined;
  try {
    entity = JSON.parse(await readFile(entityPath, "utf8")) as Record<string, unknown>;
  } catch { return { changed: false }; }
  if (entity?.kind !== "human") return { changed: false };
  let userName: string | undefined;
  try {
    const userJson = JSON.parse(await readFile(userJsonPath(home, owner.id), "utf8")) as Record<string, unknown>;
    userName = typeof userJson.name === "string" && userJson.name.trim() !== "" ? userJson.name.trim() : undefined;
  } catch { userName = undefined; }
  if (userName === undefined || userName === entity.name) return { changed: false };
  // 只在实体还是旧默认名 "owner" 时写入——用户此后经 PUT /api/profile 改的名（≠ owner）不被覆盖
  if (entity.name !== "owner") return { changed: false };
  // 实体写走 **writeAgent**（原子 + LEGACY 字段剥离；architect 指名，不要自己 writeFile）
  const { readAgent, writeAgent } = await import("../agents.ts");
  const record = await readAgent(owner.id);
  if (record === undefined) return { changed: false };
  await writeAgent({ ...record, name: userName });
  return { changed: true };
}

/** 迁移入口（两阶段顺序执行；幂等——重复跑是 no-op）。 */
export async function runIdentityMigration(home: string): Promise<MigrationResult> {
  const usersResult = await migrateUsersDir(home);
  const e1Backfilled = await backfillEntityOrigin(home);
  const inherited = await inheritEntityName(home);
  return { ...usersResult, entityNameInherited: inherited.changed, e1Backfilled };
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
