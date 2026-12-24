// M3 · 记忆退场（A5 · 05 G4）：启动时把旧的「用户记忆」根搬进主人实体的记忆根。
//
// 事实（A2 已把读序切到三角色：实体×项目 → 项目共享 → 实体 → 主人实体）：
// - 源：`$HOME/memory/user/default/`（旧四角色里的 `user` 角色，读序已不再读它）；
// - 目标：`$HOME/agents/<ownerId>/memory/`（主人实体的「实体记忆」，ownerId = agents/*/agent.json 的 human）；
// - 形态：两边都是 MemOS 的「每角色一个根」：`config.yaml` + `AGENTS.md` + runtime 子目录
//   （`data/` `logs/` `daemon/` `skills/` 各带 AGENTS.md；`data/memos.db`（+ -wal/-shm））。
//
// 为什么走 **server 启动路径**而不是脚本/admin 工具：沙箱 `memory-runtime-user` 对 agent 是 none
// （agent 写 `memory/**` 的 data/daemon/skills/logs → EPERM）；server 进程是 owner 级写权，启动时跑一次正好。
//
// 规则（幂等、不覆盖、可对账）：
// 1. 源目录不存在 → `nothing`（no-op）；
// 2. ownerId 取 `findHumanOwnerIds(home)`（唯一 human 实体；不唯一 → `failed`，不动数据）；
// 3. **预检**：源里任一文件在目标已存在且不是「生成物」（`config.yaml` / 任意 `AGENTS.md`）→ 冲突。
//    唯一例外（0007 修订）：冲突只落在 `data/memos.db` 家族（`memos.db` / `-wal` / `-shm`），且目标库的
//    **业务表全为 0**（`traces` / `sessions` / `episodes` / `policies` / `world_model` / `skills` / `feedback` …；
//    不算 `schema_migrations` / `sqlite_*` / `*_fts*` / `api_logs`）→ 目标库是**运行时空产物**（A2 切读序后旧实例
//    自动初始化出来的空库）：目标库家族先留档到 `<name>.pre-m3`（不删），再照常搬入源文件接管，`status:"migrated"`；
//    目标库任一业务表 > 0，或判定不了（打不开/不是 sqlite）→ 仍 `conflict`，**整次不搬**、源与目标都不动；
// 4. 生成物同名（`config.yaml` / `AGENTS.md`）→ **不覆盖**（保留目标那份；源侧同名旧件随整源清理，记入 skipped）；
// 5. 其余文件：mkdir 父 + `rename`（同 fs 原子改名）搬到目标；
// 6. 读源 `data/memos.db` 的 counts（`traces` / `policies`；读不到 → null）→ 搬 → 再读目标 counts；
// 7. 清理源整树（含 skipped 的旧同名件），并把空的 `memory/user`、`memory` 目录 `rmdir`（只删空）。
//
// 测试：`test/user-memory-migration.test.mjs`（幂等 / count 一致 / 目标已有文件不被破坏 / conflict / 空运行库接管）。
import { existsSync } from "node:fs";
import { access, mkdir, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { findHumanOwnerIds } from "./users-id.ts";

export type MemoryCounts = { traces: number | null; policies: number | null };

export type UserMemoryMigrationResult = {
  status: "migrated" | "nothing" | "conflict" | "failed";
  ownerId?: string;
  /** 相对 home 的路径（日志/回执用）。 */
  from?: string;
  to?: string;
  movedFiles: string[];
  skipped: Array<{ path: string; reason: string }>;
  conflicts?: string[];
  counts?: { before: MemoryCounts | null; after: MemoryCounts | null };
  /** 接管空运行库时，被挪到旁边留档的目标文件（相对目标根，如 `data/memos.db.pre-m3`）。 */
  archived?: string[];
  /** 接管时的一句话（日志 details 会带上）：`目标原为空运行库，已留档至 …`。 */
  note?: string;
  reason?: string;
};

const DB_REL = "data/memos.db";
/** memos.db 的整个文件家族：SQLite WAL 模式下 `-wal` / `-shm` 与它同生共死（必须一起留档/一起接管）。 */
const DB_FAMILY = [DB_REL, `${DB_REL}-wal`, `${DB_REL}-shm`] as const;
const DB_FAMILY_SET: ReadonlySet<string> = new Set(DB_FAMILY);
const ARCHIVE_SUFFIX = ".pre-m3";

/** 不算「业务数据」的表：schema 迁移记录 / sqlite 内部表 / FTS 影子表 / API 调用日志。 */
function isNonBusinessTable(name: string): boolean {
  if (name === "schema_migrations" || name === "api_logs") return true;
  if (name.startsWith("sqlite_")) return true;
  return name.includes("_fts");
}

const USER_MEMORY_REL = ["memory", "user", "default"] as const;

async function isDir(path: string): Promise<boolean> {
  return stat(path).then((info) => info.isDirectory(), () => false);
}

async function pathExists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

/** 目录下全部文件（相对路径 / 分隔、sorted）。 */
async function walkFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(join(dir, entry.name), rel);
      else if (entry.isFile()) out.push(rel);
    }
  };
  await walk(root, "");
  return out.sort();
}

/** 生成物：目标已有同名时「不覆盖」（别把目标里较新的 config / 说明文件盖回去）。 */
function isGenerated(rel: string): boolean {
  if (rel === "config.yaml") return true;
  return rel === "AGENTS.md" || rel.endsWith("/AGENTS.md");
}

/**
 * 读 MemOS SQLite 的「记忆条数」：`traces`（L1 记忆，searchMemory 的检索对象）+ `policies`（L2）。
 * 库不存在 → null；表不存在/打不开 → 该表 null（不猜、不阻断迁移）。
 */
export function memoryCountsOf(dbPath: string): MemoryCounts | null {
  return readCounts(dbPath);
}

/**
 * 只读打开 sqlite：库不存在 → null（**不得**读写模式开不存在的路径——会造出空库）；
 * 只读打不开（如 WAL 缺 -shm）时回退读写连接试一次（文件已存在，不会凭空造库）。
 */
function openSqlite(dbPath: string): DatabaseSync | null {
  if (!existsSync(dbPath)) return null;
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    try { return new DatabaseSync(dbPath); } catch { return null; }
  }
}

function countRowsOf(db: DatabaseSync, table: string): number | null {
  try {
    const quoted = `"${table.replaceAll('"', '""')}"`;
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${quoted}`).get() as { n?: unknown } | undefined;
    const n = typeof row?.n === "number" ? row.n : Number(row?.n);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}

function readCounts(dbPath: string): MemoryCounts | null {
  const db = openSqlite(dbPath);
  if (db === null) return null;
  try {
    return { traces: countRowsOf(db, "traces"), policies: countRowsOf(db, "policies") };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/**
 * 读目标库里**业务表**的行数（判断它是不是「空运行库」）：
 * 枚举 `sqlite_master` 的全部 table，跳过 `isNonBusinessTable`；表不存在不算数。
 * 返回 null = 判定不了（打不开 / 不是 sqlite / 查询失败）→ 调用方按「不可接管」处理（保守）。
 */
function readBusinessRows(dbPath: string): Record<string, number> | null {
  const db = openSqlite(dbPath);
  if (db === null) return null;
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>;
    const rows: Record<string, number> = {};
    for (const entry of tables) {
      const name = typeof entry?.name === "string" ? entry.name : "";
      if (name === "" || isNonBusinessTable(name)) continue;
      const n = countRowsOf(db, name);
      if (n === null) return null;
      rows[name] = n;
    }
    return rows;
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

function describeNonEmptyRows(rows: Record<string, number>): string {
  return Object.entries(rows)
    .filter(([, n]) => n > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([table, n]) => `${table}=${n}`)
    .join(", ");
}

/**
 * 把目标侧已存在的 `memos.db` 家族（db / -wal / -shm）挪到旁边留档：`<name>.pre-m3`（不删）。
 * 留档名已被占用时不覆盖既有留档，整族改用 `.pre-m3.1`、`.pre-m3.2`…（同一后缀，db 与 wal/shm 仍成组）。
 * @returns archived 相对目标根的留档路径；dbArchive 其中 `data/memos.db.pre-m3…` 那条
 */
async function archiveTargetDbFamily(to: string): Promise<{ archived: string[]; dbArchive: string }> {
  const existing: string[] = [];
  for (const rel of DB_FAMILY) {
    if (await pathExists(join(to, rel))) existing.push(rel);
  }
  let suffix = ARCHIVE_SUFFIX;
  for (let n = 1; ; n += 1) {
    const taken = await Promise.all(existing.map((rel) => pathExists(join(to, `${rel}${suffix}`))));
    if (!taken.some(Boolean)) break;
    suffix = `${ARCHIVE_SUFFIX}.${n}`;
  }
  const archived: string[] = [];
  for (const rel of existing) {
    const destRel = `${rel}${suffix}`;
    await mkdir(dirname(join(to, destRel)), { recursive: true, mode: 0o700 });
    await rename(join(to, rel), join(to, destRel));
    archived.push(destRel);
  }
  const dbArchive = `${DB_REL}${suffix}`;
  return { archived, dbArchive };
}

/** 删除空目录（非递归；`rmdir` 抛错=非空/不存在，忽略）。 */
async function rmdirQuiet(path: string): Promise<void> {
  try { await rmdir(path); } catch { /* 非空或不存在：不动 */ }
}

/**
 * 执行 M3 迁移（幂等）。**任何失败都不删源**（源是唯一副本；下次启动会重试）。
 * @param home 家目录绝对路径（`resolveHome()` 或测试的临时家目录）
 */
export async function migrateUserMemory(home: string): Promise<UserMemoryMigrationResult> {
  const from = join(home, ...USER_MEMORY_REL);
  if (!(await isDir(from))) {
    return { status: "nothing", movedFiles: [], skipped: [] };
  }

  let owners: string[];
  try {
    owners = await findHumanOwnerIds(home);
  } catch (error) {
    return { status: "failed", movedFiles: [], skipped: [], reason: error instanceof Error ? error.message : String(error) };
  }
  if (owners.length !== 1) {
    return {
      status: "failed", movedFiles: [], skipped: [],
      reason: owners.length === 0
        ? 'agents/*/agent.json 里找不到 kind:"human" 的实体'
        : `agents/ 里有多个 human 实体（${owners.join(", ")}）：不猜`,
    };
  }
  const ownerId = owners[0]!;
  const to = join(home, "agents", ownerId, "memory");

  const files = await walkFiles(from);
  const conflicts: string[] = [];
  for (const rel of files) {
    if (!isGenerated(rel) && await pathExists(join(to, rel))) conflicts.push(rel);
  }

  let archived: string[] | undefined;
  let note: string | undefined;
  if (conflicts.length > 0) {
    // 冲突只落在 memos.db 家族（且 db 本身在冲突里）才谈「空运行库接管」；否则仍是普通冲突。
    const onlyDbFamily = conflicts.includes(DB_REL) && conflicts.every((rel) => DB_FAMILY_SET.has(rel));
    const rows = onlyDbFamily ? readBusinessRows(join(to, DB_REL)) : null;
    const nonEmpty = rows === null ? "" : describeNonEmptyRows(rows);
    if (rows === null || nonEmpty !== "") {
      const reason = !onlyDbFamily
        ? "目标已有同名且非生成物文件——整次不搬（不覆盖、不丢源）"
        : rows === null
          ? "目标 data/memos.db 无法判定是否为空运行库——整次不搬（不覆盖、不丢源）"
          : `目标 data/memos.db 有业务数据（${nonEmpty}）——真冲突，整次不搬（不覆盖、不丢源）`;
      return {
        status: "conflict", ownerId, from: `memory/user/default`, to: `agents/${ownerId}/memory`,
        movedFiles: [], skipped: [], conflicts,
        reason,
      };
    }
    // 目标业务表全 0 → 运行时空产物：原 db 家族留档（不删）→ 正常搬入源文件接管。
    const archive = await archiveTargetDbFamily(to);
    archived = archive.archived;
    note = `目标原为空运行库，已留档至 agents/${ownerId}/memory/${archive.dbArchive}`;
  }

  const before = readCounts(join(from, "data", "memos.db"));
  await mkdir(to, { recursive: true, mode: 0o700 });
  const movedFiles: string[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  for (const rel of files) {
    const src = join(from, rel);
    const dest = join(to, rel);
    if (await pathExists(dest)) {
      skipped.push({ path: rel, reason: "目标已有同名（生成物，不覆盖）" });
      continue;
    }
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    await rename(src, dest);
    movedFiles.push(rel);
  }
  const after = readCounts(join(to, "data", "memos.db"));

  // 源整树清掉（含 skipped 的旧同名生成物）；空的 memory/user、memory 也收掉（只删空）。
  await rm(from, { recursive: true, force: true });
  await rmdirQuiet(join(home, "memory", "user"));
  await rmdirQuiet(join(home, "memory"));

  return {
    status: "migrated", ownerId, from: "memory/user/default", to: `agents/${ownerId}/memory`,
    movedFiles, skipped, counts: { before, after },
    ...(archived !== undefined ? { archived } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}
