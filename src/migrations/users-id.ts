// 身份地基迁移（Task 0001 · P0-A/C；0003 M2/M3 重写；0005 三处数据安全）。**可重入、可回滚**。
//
// 两阶段（03-设计修订 §7 实施顺序 1→2）：
//  1. users/<legacy>/ → users/<ownerId>/：目录改名 + user.json 的 id 改写 + LEGACY 指针一版
//     （回滚 = 按指针反向改名 + 删指针 + user.json.id 还原，`--rollback`）；
//  2. E1 回填：现有 **ai** 实体（**含归档**——归档不删 E1，迁移口径一致）全部 insert
//     `(local, <id>, ownerId)`，幂等（OR IGNORE）；**human 不打**（"我是谁"由账号 id 决定）。
//
// 安全边界：**只操作 `users/` 与 `agents/` 的目录与文件**，不碰用户实例的其它任何东西；
// 幂等靠三道闸：目标目录已存在 → 核对/修复（不 skip）；LEGACY 指针已存在 → 跳过；E1 用 OR IGNORE。
//
// 0005 三处数据安全（reviewer 复核）：
//  a) 回滚与迁移**同一个原子写**（writeUserJsonAtomic → writeTextAtomic），失败不留半份；
//  b) 目标缺 user.json 时**先找可迁移源**再考虑造最小档案（源内容搬进目标、源目录吸收删除）；
//  c) 目标修正时**补写 LEGACY 指针**（"改名后写指针前崩溃"的场景，user.json 里的旧 id
//     就是源目录名——指针 = LEGACY-<旧id>，回滚可达）。
// Task 0001 · P1（2026-12-21）：入口可执行 + `--scope` 两段式——ownerId 由调用方**注入**
// （不再 ensureOwnerUser()：没有 state/ 时会 insert 一个新 owner，把 users/ 改名到一个捏造的 id 上）；
// files 段由 scope.ts 的护栏守着，只改 git 跟踪的文件，phase 2（写 state/）整段跳过。
import { readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolveHome } from "../home.ts";
import { agentKindOf } from "../agents.ts";
import { countByEntity, insertEntityOrigin } from "../entity-origin.ts";
import { writeTextAtomic } from "../atomic-file.ts";
import { type MigrationScope, withMigrationScope } from "./scope.ts";

export type { MigrationScope };

const USERS_DIR = "users";
const LEGACY_PREFIX = "LEGACY-";

export type MigrationStatus = "migrated" | "skipped" | "repaired" | "nothing" | "not-run";

export type MigrationResult = {
  /** 本次实际执行的段（runtime-only 时 status 为 not-run） */
  scope: MigrationScope;
  /** 注入的 owner id（users/ 的唯一合法目录名） */
  ownerId: string;
  status: MigrationStatus;
  from?: string;
  to?: string;
  /** M3-1：被跳过的目录与原因（不校验不迁移） */
  skipped?: Array<{ dir: string; reason: string }>;
  /** M2：是否把旧档案的显示名继承进了 human 实体 */
  entityNameInherited?: boolean;
  /** T3 · A2：是否把旧档案的 createdAt 回填进了 human 实体（只为存量 human，其它实体留空不伪造） */
  createdAtBackfilled?: boolean;
  /** 0005-b：目标缺档时吸收的可迁移源目录名（源目录已被吸收删除） */
  adoptedFrom?: string;
  /** E1 回填的**新插入**行数（OR IGNORE 跳过的不计） */
  e1Backfilled: number;
  /** 迁移后 users/ 里除 ownerId 外的目录（LEGACY-* 与说明文件除外）——非空 = 有目录被跳过 */
  leftover: string[];
};

/** 迁移选项：ownerId **必填**（旧的 ensureOwnerUser() 兜底会捏造新 owner，已删）。 */
export type MigrationOptions = { ownerId: string; scope?: MigrationScope };

const USER_JSON_FILE = "user.json";
const userJsonPath = (home: string, id: string) => join(home, USERS_DIR, id, USER_JSON_FILE);

/**
 * 有效迁移源判定（Task 0005 · M3-1 的**唯一实现**）：user.json 存在、可解析、`id === 目录名`。
 * 选源循环与「目标缺档找源」（0005-b）共用——判据两处各写一遍必漂（C514）。
 */
async function sourceCheckOf(
  usersRoot: string,
  d: string,
): Promise<{ ok: true; raw: Record<string, unknown> } | { ok: false; reason: string }> {
  const text = await readFile(join(usersRoot, d, "user.json"), "utf8").catch(() => undefined);
  if (text === undefined) return { ok: false, reason: "缺 user.json（不是有效用户实体目录）" };
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const id = typeof raw.id === "string" ? raw.id : "";
    if (id === "") return { ok: false, reason: "user.json 缺 id" };
    if (id !== d) return { ok: false, reason: `user.json.id(${id}) 与目录名不一致` };
    return { ok: true, raw };
  } catch {
    return { ok: false, reason: "user.json 坏 JSON" };
  }
}

/** user.json 原子写（Task 0003 · M3-3）：**复用 writeTextAtomic**（随机 tmp 后缀，并发安全——
 * reviewer 0005 · P7-a：固定 .tmp 两路并发互相踩，8 路并发抛 7 个 ENOENT）。
 * 迁移与回滚都用它（0005-a：回滚不允许裸写）。不要在此自写 tmp+rename。 */
async function writeUserJsonAtomic(home: string, id: string, raw: Record<string, unknown>): Promise<void> {
  await writeTextAtomic(userJsonPath(home, id), JSON.stringify(raw, null, 2) + "\n");
}

/**
 * 阶段 1（Task 0003 · M3 重写 + 0005-b/c 补强）：账号 id 统一。
 *
 * - **选源必须校验**：sourceCheckOf——目录里有 user.json、且其 `id` 与目录名一致；否则跳过并记入
 *   `skipped`（实测：无 user.json 的假目录被改名为 owner 目录后 ENOENT，真目录没迁）；
 * - **目标存在不许 skip**：核对/修正目标的 `user.json.id` → ownerId（**原子写**）；
 *   0005-b：目标缺 user.json 时先找可迁移源、把源目录整体搬进目标（吸收删除）；
 *   0005-c：修正时**补写 LEGACY 指针**（指针 = LEGACY-<旧id>，回滚可达）。
 * - LEGACY 指针一版（回滚依据）。
 */
async function migrateUsersDir(home: string, ownerId: string): Promise<Omit<MigrationResult, "e1Backfilled" | "scope" | "ownerId" | "leftover">> {
  // ownerId 由调用方注入（不再 ensureOwnerUser()）：最小档案的占位名保持旧的 "owner"
  const owner = { id: ownerId, username: OWNER_PLACEHOLDER_NAME };
  const usersRoot = join(home, USERS_DIR);
  const entries = await readdir(usersRoot, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  const skipped: Array<{ dir: string; reason: string }> = [];

  // ── 目标已存在：不 skip——核对/修正 user.json.id → ownerId（M3-2），保证 id 真的被修 ──
  if (dirs.includes(owner.id)) {
    const jsonPath = userJsonPath(home, owner.id);
    let raw: Record<string, unknown> | undefined;
    try {
      raw = JSON.parse(await readFile(jsonPath, "utf8")) as Record<string, unknown>;
    } catch { raw = undefined; }
    let repaired = false;
    if (raw === undefined) {
      // 0005-b：目标缺 user.json 时**先找可迁移源**（sourceCheckOf：user.json 存在且 id===目录名）——
      // 有则把源目录整体搬进目标（user.json 由原子写落，id 修正；avatar 等文件随迁），
      // 源目录吸收删除 + LEGACY 指针（回滚可达）；没有才造最小档案。
      let sourceRaw: Record<string, unknown> | undefined;
      let sourceDir: string | undefined;
      for (const d of dirs.filter((x) => !x.startsWith(LEGACY_PREFIX))) {
        const check = await sourceCheckOf(usersRoot, d);
        if (check.ok) { sourceRaw = check.raw; sourceDir = d; break; }
        skipped.push({ dir: d, reason: check.reason });
      }
      if (sourceDir !== undefined && sourceRaw !== undefined) {
        for (const entry of await readdir(join(usersRoot, sourceDir), { withFileTypes: true })) {
          if (!entry.isFile() || entry.name === USER_JSON_FILE) continue;
          await rename(join(usersRoot, sourceDir, entry.name), join(usersRoot, owner.id, entry.name)).catch(() => undefined);
        }
        await writeUserJsonAtomic(home, owner.id, { ...sourceRaw, id: owner.id });
        // LEGACY 指针：新建标记文件，不要求原子写——失败只会导致回滚不可达、不破坏既有数据；
        // 且回滚可从 user.json 的旧 id 反推源目录名兑底。非遗漏（0005 验收时 architect 确认）。
        await writeFile(join(usersRoot, `${LEGACY_PREFIX}${sourceDir}`), owner.id, "utf8");
        await rm(join(usersRoot, sourceDir), { recursive: true, force: true });
        return { status: "repaired", to: owner.id, skipped, adoptedFrom: sourceDir };
      }
      await writeUserJsonAtomic(home, owner.id, { id: owner.id, name: owner.username, createdAt: new Date().toISOString() });
      repaired = true;
    } else if (raw.id !== owner.id) {
      // 0005-c：修正时**补写 LEGACY 指针**——"rename 完成、写指针前崩溃"的场景里，
      // user.json 里的旧 id 就是源目录名：指针 = LEGACY-<旧id>，回滚可达（恢复旧名与旧 id）。
      const oldId = String(raw.id);
      raw.id = owner.id;
      await writeUserJsonAtomic(home, owner.id, raw);
      // LEGACY 指针：新建标记文件，不要求原子写（同上说明——回滚可达性标记，不破坏数据）。
      await writeFile(join(usersRoot, `${LEGACY_PREFIX}${oldId}`), owner.id, "utf8");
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

  // ── 选源：sourceCheckOf（M3-1 判据唯一实现），否则跳过并记录 ──
  let source: { dir: string; raw: Record<string, unknown> } | undefined;
  for (const d of dirs.filter((x) => !x.startsWith(LEGACY_PREFIX))) {
    const check = await sourceCheckOf(usersRoot, d);
    if (!check.ok) {
      skipped.push({ dir: d, reason: check.reason });
      continue;
    }
    source = { dir: d, raw: check.raw };
    break;
  }
  if (source === undefined) return { status: "nothing", skipped };

  // ── 迁移：改名 → 原子改写 user.json.id → LEGACY 指针 ──
  await rename(join(usersRoot, source.dir), join(usersRoot, owner.id));
  const migrated = { ...source.raw, id: owner.id };
  await writeUserJsonAtomic(home, owner.id, migrated);
  // LEGACY 指针：新建标记文件，不要求原子写（同上说明——回滚可达性标记，不破坏数据）。
  await writeFile(join(usersRoot, `${LEGACY_PREFIX}${source.dir}`), owner.id, "utf8");
  return { status: "migrated", from: source.dir, to: owner.id, skipped };
}

/** 阶段 2：E1 回填——扫描 agents/ 下**全部**实体目录（含归档），仅 ai 打行。幂等（OR IGNORE）。 */
async function backfillEntityOrigin(home: string, ownerId: string): Promise<number> {
  const agentsRoot = join(home, "agents");
  const entries = await readdir(agentsRoot, { withFileTypes: true }).catch(() => []);
  let inserted = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const text = await readFile(join(agentsRoot, entry.name, "agent.json"), "utf8").catch(() => undefined);
    if (text === undefined) continue; // 无 agent.json：不回填
    try {
      const record = JSON.parse(text) as Record<string, unknown>;
      if (agentKindOf(record as never) !== "ai") continue; // human 不打（评审关门决策）
      const before = countByEntity(entry.name);
      insertEntityOrigin(entry.name, ownerId);
      if (countByEntity(entry.name) > before) inserted += 1;
    } catch { /* 坏 agent.json：跳过（迁移不因单个坏实体失败） */ }
  }
  return inserted;
}

const OWNER_ID_PREFIX = "u-";
/** 最小档案的占位名（与旧 ensureOwnerUser().username 一致；真名由 inheritEntityName 继承）。 */
const OWNER_PLACEHOLDER_NAME = "owner";

/** users/ 下的目录名（排除 LEGACY-* 指针与点文件）。 */
async function listUserDirs(home: string): Promise<string[]> {
  const entries = await readdir(join(home, USERS_DIR), { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    .filter((name) => !name.startsWith(LEGACY_PREFIX)).sort();
}

/** 事后断言（P1）：迁移后 users/ 里出现第二个 `u-*` 目录 = 有另一个 owner 被捏造出来 → 中止。 */
async function assertNoSecondOwnerDir(home: string, ownerId: string): Promise<void> {
  const strangers = (await listUserDirs(home)).filter((dir) => dir.startsWith(OWNER_ID_PREFIX) && dir !== ownerId);
  if (strangers.length > 0) {
    throw new Error(
      `迁移后 users/ 出现第二个 owner 目录：${strangers.join(", ")}（期望只有 ${ownerId}）`
      + "——立即中止：先查清多出来的 uuid 从哪来（旧版本在空 state/ 下跑会捏造一个）",
    );
  }
}

/** home 参数与 LIFEOS_HOME 必须一致：readAgent/writeAgent/openGuestDb 读的是 resolveHome()，不是入参。 */
function assertHomeMatchesEnv(home: string): void {
  const fromEnv = resolve(resolveHome());
  const target = resolve(home);
  if (target !== fromEnv) {
    throw new Error(`home(${target}) 与 LIFEOS_HOME(${fromEnv}) 不一致：迁移的部分步骤经 resolveHome() 读写，两者必须相等`);
  }
}

/** files 段的前置校验：owner id 必须由文件侧证据成立（**不查运行库**）。 */
async function assertFilesOwnerEntity(home: string, ownerId: string): Promise<void> {
  const path = join(home, "agents", ownerId, "agent.json");
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text === undefined) {
    throw new Error(
      "files 模式不得访问运行库（无法从 state/ 校验 owner id），"
      + `而 agents/${ownerId}/agent.json 不存在：拒绝把 users/ 改名到一个没有实体的 id`,
    );
  }
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`agents/${ownerId}/agent.json 坏 JSON：无法校验 owner id`);
  }
  if (agentKindOf(record) !== "human") {
    throw new Error(`agents/${ownerId}/agent.json 的 kind 是 ${String(record.kind)}，不是 human：owner id 取错了？`);
  }
}

/** 从文件侧找 human 实体（files 段解析 owner id 的唯一来源；`agents/` 是 git 跟踪的）。 */
export async function findHumanOwnerIds(home: string): Promise<string[]> {
  const entries = await readdir(join(home, "agents"), { withFileTypes: true }).catch(() => []);
  const ids: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const text = await readFile(join(home, "agents", entry.name, "agent.json"), "utf8").catch(() => undefined);
    if (text === undefined) continue;
    try {
      const record = JSON.parse(text) as Record<string, unknown>;
      if (agentKindOf(record) !== "human") continue;
      if (typeof record.archivedAt === "string" && record.archivedAt !== "") continue;
      ids.push(entry.name);
    } catch { /* 坏 agent.json：跳过（与 backfillEntityOrigin 同口径，迁移不因单个坏实体失败） */ }
  }
  return ids.sort();
}

/**
 * 迁移入口（段由 `scope` 决定；幂等——重复跑是 no-op）。
 *
 * - `files`：users/ 改名 + user.json.id + LEGACY 指针 + 实体名继承；**整段跳过 phase 2**（写 state/）；
 * - `runtime`：只做 E1 回填（OR IGNORE 幂等），`status` 为 not-run（users 段不在本 scope）；
 * - `all`：两段连续跑（仅主区；停服后使用）。
 */
export async function runIdentityMigration(home: string, options: MigrationOptions): Promise<MigrationResult> {
  const ownerId = options.ownerId.trim();
  if (ownerId === "") throw new Error("runIdentityMigration 需要显式 ownerId（不再自动创建 owner）");
  const scope = options.scope ?? "all";
  assertHomeMatchesEnv(home);
  // files 段唯一的 owner id 证据是文件侧（它不查运行库）；runtime/all 的 owner 来自运行库或显式参数。
  if (scope === "files") await assertFilesOwnerEntity(home, ownerId);
  return withMigrationScope(scope, async () => {
    let usersResult: Omit<MigrationResult, "e1Backfilled" | "scope" | "ownerId" | "leftover">;
    if (scope === "runtime") {
      usersResult = { status: "not-run" };
    } else {
      const migrated = await migrateUsersDir(home, ownerId);
      await assertNoSecondOwnerDir(home, ownerId);
      const inherited = await inheritEntityName(home, ownerId);
      usersResult = { ...migrated, entityNameInherited: inherited.changed, createdAtBackfilled: inherited.createdAtChanged };
    }
    const e1Backfilled = scope === "files" ? 0 : await backfillEntityOrigin(home, ownerId);
    const leftover = scope === "runtime" ? [] : (await listUserDirs(home)).filter((dir) => dir !== ownerId);
    return { scope, ownerId, ...usersResult, e1Backfilled, leftover };
  });
}

/** M2（Task 0003；T3 · A2 加 createdAt）：把旧档案的显示名与创建时间写进**已存在的 human 实体**（一次性继承）。
 *
 * 真机场景：实体在 0001 之前就已创建，name 是旧硬编码 "owner"——迁移把目录 id 修对了、
 * 实体仍叫 owner。幂等口径（architect 追加约束）：**只写占位名**（entity.name === "owner"）；
 * 实体名已被用户改过（≠ owner）→ 不覆盖。createdAt 只在实体没有时从旧档案补（其它实体留空不伪造）。
 * 实体写走 **writeAgent**（原子 + LEGACY 剥离）。 */
async function inheritEntityName(home: string, ownerId: string): Promise<{ changed: boolean; createdAtChanged: boolean }> {
  const entityPath = join(home, "agents", ownerId, "agent.json");
  let entity: Record<string, unknown> | undefined;
  try {
    entity = JSON.parse(await readFile(entityPath, "utf8")) as Record<string, unknown>;
  } catch { return { changed: false, createdAtChanged: false }; }
  if (entity?.kind !== "human") return { changed: false, createdAtChanged: false };
  let userName: string | undefined;
  let userCreatedAt: string | undefined;
  try {
    const raw = JSON.parse(await readFile(userJsonPath(home, ownerId), "utf8")) as Record<string, unknown>;
    userName = typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : undefined;
    userCreatedAt = typeof raw.createdAt === "string" && raw.createdAt !== "" ? raw.createdAt : undefined;
  } catch { userName = undefined; userCreatedAt = undefined; }
  const inheritName = userName !== undefined && userName !== entity.name && entity.name === "owner";
  const backfillCreatedAt = userCreatedAt !== undefined && entity.createdAt === undefined;
  if (!inheritName && !backfillCreatedAt) return { changed: false, createdAtChanged: false };
  // 实体写走 **writeAgent**（原子 + LEGACY 字段剥离；architect 指名，不要自己 writeFile）
  const { readAgent, writeAgent } = await import("../agents.ts");
  const record = await readAgent(ownerId);
  if (record === undefined) return { changed: false, createdAtChanged: false };
  await writeAgent({
    ...record,
    ...(inheritName && userName !== undefined ? { name: userName } : {}),
    ...(backfillCreatedAt && userCreatedAt !== undefined ? { createdAt: userCreatedAt } : {}),
  });
  return { changed: inheritName, createdAtChanged: backfillCreatedAt };
}

/** 回滚入口（只回滚阶段 1 的目录改名；E1 行不动——回填是"补事实"，幂等无害）。
 * 0005-a：user.json 的 id 还原走**同一个原子写**（writeUserJsonAtomic）——失败抛出不留半份。 */
export async function rollbackIdentityMigration(home: string): Promise<{ reverted: string | undefined }> {
  const usersRoot = join(home, USERS_DIR);
  const entries = await readdir(usersRoot, { withFileTypes: true }).catch(() => []);
  const pointer = entries.find((e) => e.isFile() && e.name.startsWith(LEGACY_PREFIX));
  if (pointer === undefined) return { reverted: undefined };
  const ownerId = (await readFile(join(usersRoot, pointer.name), "utf8")).trim();
  const legacyId = pointer.name.slice(LEGACY_PREFIX.length);
  await rename(join(usersRoot, ownerId), join(usersRoot, legacyId));
  const jsonPath = userJsonPath(home, legacyId);
  const raw = JSON.parse(await readFile(jsonPath, "utf8").catch(() => "{}")) as Record<string, unknown>;
  if (raw.id === ownerId) {
    raw.id = legacyId;
    await writeUserJsonAtomic(home, legacyId, raw);
  }
  await unlink(join(usersRoot, pointer.name));
  return { reverted: legacyId };
}

/** 启动检测（T2b · A2）：身份迁移是否还没跑——`users/` 下仍有非 ownerId 的旧目录。
 * 纯读（不建任何目录、不碰 state/）；返回待迁目录列表。 */
export async function identityMigrationPending(home: string): Promise<{ pending: boolean; dirs: string[] }> {
  const entries = await readdir(join(home, USERS_DIR), { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith(LEGACY_PREFIX)).map((e) => e.name).sort();
  if (dirs.length === 0) return { pending: false, dirs: [] };
  const owners = await findHumanOwnerIds(home);
  const ownerId = owners.length === 1 ? owners[0] : undefined;
  const pending = dirs.filter((dir) => dir !== ownerId);
  return { pending: pending.length > 0, dirs: pending };
}

export type IdentityMigrationPreview = {
  dryRun: true;
  scope: MigrationScope;
  ownerId: string;
  steps: string[];
  users: { action: "migrate" | "repair" | "nothing"; from?: string; to?: string; skipped: Array<{ dir: string; reason: string }> };
  entity: { exists: boolean; willInheritName: boolean; willBackfillCreatedAt: boolean };
  runtime: { willBackfillAiEntities: number };
};

/** `--dry-run`（T2b · A2）：列清单、**不写任何东西**（与 `runIdentityMigration` 同一份判定口径）。 */
export async function previewIdentityMigration(home: string, options: MigrationOptions): Promise<IdentityMigrationPreview> {
  const scope = options.scope ?? "all";
  const ownerId = options.ownerId.trim();
  if (ownerId === "") throw new Error("previewIdentityMigration 需要显式 ownerId");
  const usersRoot = join(home, USERS_DIR);
  const entries = await readdir(usersRoot, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith(LEGACY_PREFIX)).map((e) => e.name).sort();
  const skipped: Array<{ dir: string; reason: string }> = [];
  let action: IdentityMigrationPreview["users"]["action"] = "nothing";
  let from: string | undefined;
  if (scope !== "runtime") {
    if (dirs.includes(ownerId)) {
      action = "repair";
      const check = await sourceCheckOf(usersRoot, ownerId);
      if (!check.ok) {
        for (const d of dirs.filter((x) => x !== ownerId)) {
          const c = await sourceCheckOf(usersRoot, d);
          if (c.ok) { from = d; break; }
          skipped.push({ dir: d, reason: c.reason });
        }
      }
    } else {
      for (const d of dirs) {
        const check = await sourceCheckOf(usersRoot, d);
        if (!check.ok) { skipped.push({ dir: d, reason: check.reason }); continue; }
        action = "migrate"; from = d; break;
      }
    }
  }
  let entity: IdentityMigrationPreview["entity"] = { exists: false, willInheritName: false, willBackfillCreatedAt: false };
  // 旧档案在迁移前可能还在 <from> 目录下（尚未改名到 ownerId）——预览按“迁后会读到的来源”读。
  const profileId = dirs.includes(ownerId) ? ownerId : from;
  try {
    const record = JSON.parse(await readFile(join(home, "agents", ownerId, "agent.json"), "utf8")) as Record<string, unknown>;
    const raw = profileId === undefined
      ? {}
      : JSON.parse(await readFile(userJsonPath(home, profileId), "utf8")) as Record<string, unknown>;
    const userName = typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : undefined;
    const userCreatedAt = typeof raw.createdAt === "string" && raw.createdAt !== "" ? raw.createdAt : undefined;
    const isHuman = agentKindOf(record as never) === "human";
    entity = {
      exists: true,
      willInheritName: isHuman && record.name === "owner" && userName !== undefined && userName !== record.name,
      willBackfillCreatedAt: isHuman && record.createdAt === undefined && userCreatedAt !== undefined,
    };
  } catch { /* 没有实体或旧档案：不继承 */ }
  let aiEntities = 0;
  for (const entry of await readdir(join(home, "agents"), { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    try {
      const record = JSON.parse(await readFile(join(home, "agents", entry.name, "agent.json"), "utf8")) as Record<string, unknown>;
      if (agentKindOf(record as never) === "ai") aiEntities += 1;
    } catch { /* skip */ }
  }
  const steps: string[] = [];
  if (action === "migrate") steps.push(`users/${from} → users/${ownerId}（目录改名 + user.json.id）`);
  else if (action === "repair") steps.push(`users/${ownerId}：核对/修复 user.json.id`);
  else steps.push("users/：无旧目录可迁（nothing）");
  for (const item of skipped) steps.push(`跳过 users/${item.dir}：${item.reason}`);
  if (entity.willInheritName) steps.push("human 实体显示名：从旧档案继承（实体名为占位 owner 时）");
  if (entity.willBackfillCreatedAt) steps.push("human 实体 createdAt：从旧档案回填");
  if (scope !== "files") steps.push(`runtime：E1 回填候选 ${aiEntities} 个 ai 实体（幂等 OR IGNORE）`);
  return {
    dryRun: true, scope, ownerId, steps,
    users: { action, ...(from !== undefined ? { from } : {}), ...(action !== "nothing" ? { to: ownerId } : {}), skipped },
    entity,
    runtime: { willBackfillAiEntities: scope === "files" ? 0 : aiEntities },
  };
}
