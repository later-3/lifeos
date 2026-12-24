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
// 3. **预检**：源里任一文件在目标已存在且不是「生成物」（`config.yaml` / 任意 `AGENTS.md`）→ `conflict`，
//    **整次不搬**、源保持原样（数据优先，不覆盖目标，也不丢源）；
// 4. 生成物同名（`config.yaml` / `AGENTS.md`）→ **不覆盖**（保留目标那份；源侧同名旧件随整源清理，记入 skipped）；
// 5. 其余文件：mkdir 父 + `rename`（同 fs 原子改名）搬到目标；
// 6. 读源 `data/memos.db` 的 counts（`traces` / `policies`；读不到 → null）→ 搬 → 再读目标 counts；
// 7. 清理源整树（含 skipped 的旧同名件），并把空的 `memory/user`、`memory` 目录 `rmdir`（只删空）。
//
// 测试：`test/user-memory-migration.test.mjs`（幂等 / count 一致 / 目标已有文件不被破坏 / conflict）。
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
  reason?: string;
};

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

function readCounts(dbPath: string): MemoryCounts | null {
  // 库不存在 → null（**不得**以读写模式开一个不存在的路径——那样会造出空库）。
  if (!existsSync(dbPath)) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    // 只读打不开（如 WAL 缺 -shm）时回退读写连接试一次（文件已存在，不会凭空造库）。
    try { db = new DatabaseSync(dbPath); } catch { return null; }
  }
  try {
    const countOf = (table: string): number | null => {
      try {
        const row = db!.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: unknown } | undefined;
        const n = typeof row?.n === "number" ? row.n : Number(row?.n);
        return Number.isFinite(n) ? n : null;
      } catch { return null; }
    };
    return { traces: countOf("traces"), policies: countOf("policies") };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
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
  if (conflicts.length > 0) {
    return {
      status: "conflict", ownerId, from: `memory/user/default`, to: `agents/${ownerId}/memory`,
      movedFiles: [], skipped: [], conflicts,
      reason: "目标已有同名且非生成物文件——整次不搬（不覆盖、不丢源）",
    };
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
  };
}
